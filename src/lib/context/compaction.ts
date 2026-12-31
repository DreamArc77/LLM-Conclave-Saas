import { streamFromOpenAI } from '@/lib/providers/openai-adapter';
import { streamFromAnthropic } from '@/lib/providers/anthropic-adapter';
import { streamFromGemini } from '@/lib/providers/gemini-adapter';
import { logger } from '@/lib/logger';
import { recordUsageLogs } from '@/lib/ops/usage-logger';
import {
  COMPACTION_SUMMARY_LABEL,
  estimateMessagesTokens,
  estimateTokens,
  splitForRollingCompaction,
  trimContextForBudget,
  truncateOversizedText,
  type ContextMessage,
} from './tokens';
import { selectUtilityModel, type UtilityModelCandidate } from './utility-model';
import {
  COMPACT_MAX_KEEP_TOKENS,
  COMPACT_MIN_KEEP_MESSAGES,
  SERVER_COMPACT_TRIGGER_TOKENS,
} from '@/config/credit-packages';
import type { Locale } from '@/i18n';

/** Hard input cap for the compaction LLM call itself so even huge legacy sessions stay safe. */
export const MAX_COMPACTION_INPUT_TOKENS = 48_000;
/** Output cap for structured rolling summaries (~800–1,200 words). */
const COMPACTION_MAX_OUTPUT_TOKENS = 2048;

export interface CompactConversationParams {
  existingSummary?: string | null;
  messages: ContextMessage[];
  locale?: Locale;
  fallbackModels?: UtilityModelCandidate[];
}

export interface CompactConversationResult {
  summary: string;
  inputTokens: number;
  outputTokens: number;
  modelId: string;
}

function buildRollingSummaryPrompt(
  existingSummary: string | null | undefined,
  messages: ContextMessage[],
  locale?: Locale
): string {
  const safeExisting = existingSummary?.trim()
    ? truncateOversizedText(existingSummary.trim(), 4000, locale)
    : '';

  const trimmed = trimContextForBudget(messages, MAX_COMPACTION_INPUT_TOKENS - 6000, {
    locale,
  });

  const transcript = trimmed.messages
    .map((m) => {
      const label = m.role === 'user' ? 'User' : (m.displayName || 'AI');
      return `${label}:\n${m.content}`;
    })
    .join('\n\n');

  const priorSection = safeExisting
    ? `\nExisting Summary (from earlier turns — merge and preserve all still-relevant facts):\n${safeExisting}\n`
    : '';

  return `You are maintaining a rolling memory brief for a multi-LLM discussion. Produce ONE updated, high-density structured summary that merges the existing summary (if any) with the newly archived turns below.

Rules:
1. Use the SAME primary language as the conversation.
2. Keep the summary concise (roughly 500–900 words) while retaining full factual fidelity so models can seamlessly continue the discussion.
3. Deduplicate overlapping points across models, but preserve meaningful disagreements with model attribution (e.g., "[Model A] argued X; [Model B] countered Y").
4. Organize clearly under these compact headings:
   - Original Goal & User Constraints (preserve concrete requirements, numbers, files, or context)
   - Agreed Conclusions & Decisions
   - Key Disagreements & Model Stances
   - Important Details, Data & Rejected Options
   - Open Questions
5. Omit pleasantries, filler, and verbatim repetition. Output ONLY the updated summary.
${priorSection}
Newly Archived Turns:
${transcript}

Updated Summary:`;
}

/**
 * Execute an incremental rolling compaction LLM call using the cheapest configured utility model.
 */
export async function compactConversation(
  params: CompactConversationParams
): Promise<CompactConversationResult> {
  const { existingSummary, messages, locale, fallbackModels } = params;

  if (!messages.length) {
    throw new Error('No messages to compact');
  }

  const utilityModel = selectUtilityModel('compact', fallbackModels);
  if (!utilityModel) {
    throw new Error('No model available for compaction');
  }

  const prompt = buildRollingSummaryPrompt(existingSummary, messages, locale);

  let summary = '';
  let inputTokens = 0;
  let outputTokens = 0;

  const writeSSE = async (data: { type: string; content?: string }) => {
    if (data.type === 'chunk' && data.content) {
      summary += data.content;
    }
  };

  const onUsage = (usage: { inputTokens: number; outputTokens: number }) => {
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
  };

  switch (utilityModel.protocol) {
    case 'openai-compatible':
      await streamFromOpenAI({
        apiKey: utilityModel.apiKey,
        baseUrl: utilityModel.baseUrl,
        model: utilityModel.modelId,
        messages: [{ role: 'user', content: prompt }],
        writeSSE,
        onUsage,
        maxTokens: COMPACTION_MAX_OUTPUT_TOKENS,
        reasoningEnabled: false,
      });
      break;
    case 'anthropic':
      await streamFromAnthropic({
        apiKey: utilityModel.apiKey,
        baseUrl: utilityModel.baseUrl,
        model: utilityModel.modelId,
        messages: [{ role: 'user', content: prompt }],
        writeSSE,
        onUsage,
        maxTokens: COMPACTION_MAX_OUTPUT_TOKENS,
        reasoningEnabled: false,
      });
      break;
    case 'google-gemini':
      await streamFromGemini({
        apiKey: utilityModel.apiKey,
        baseUrl: utilityModel.baseUrl,
        model: utilityModel.modelId,
        messages: [{ role: 'user', content: prompt }],
        writeSSE,
        onUsage,
        maxTokens: COMPACTION_MAX_OUTPUT_TOKENS,
        reasoningEnabled: false,
      });
      break;
    default:
      throw new Error(`Unsupported protocol for compaction: ${utilityModel.protocol}`);
  }

  const cleaned = summary.trim();
  if (!cleaned) {
    throw new Error('Compaction model returned empty summary');
  }

  logger.info(
    `[COMPACT] model=${utilityModel.displayName}(${utilityModel.modelId}) ` +
      `archived=${messages.length} hasPrior=${!!existingSummary} ` +
      `in=${inputTokens} out=${outputTokens}`
  );

  void recordUsageLogs([
    {
      sessionId: 'compact',
      modelId: utilityModel.modelId,
      displayName: utilityModel.displayName,
      taskType: 'compact',
      inputTokens,
      outputTokens,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      truncated: false,
      isError: false,
    },
  ]);

  return {
    summary: cleaned,
    inputTokens,
    outputTokens,
    modelId: utilityModel.modelId,
  };
}

export interface PreRelayCompactionResult {
  compacted: boolean;
  priorContext: ContextMessage[];
  summary?: string;
  throughTimestamp?: number;
  throughId?: string;
  originalTokens: number;
  finalTokens: number;
}

/**
 * Server-side pre-relay guardrail:
 * If incoming `priorContext` exceeds `SERVER_COMPACT_TRIGGER_TOKENS` (e.g. legacy uncompacted
 * session, rapid follow-up before background compaction settled, or stale client),
 * compact older turns synchronously before invoking any expensive debate models.
 */
export async function compactPriorContextIfNeeded(params: {
  priorContext: ContextMessage[];
  locale?: Locale;
  fallbackModels?: UtilityModelCandidate[];
  triggerTokens?: number;
}): Promise<PreRelayCompactionResult> {
  const {
    priorContext,
    locale,
    fallbackModels,
    triggerTokens = SERVER_COMPACT_TRIGGER_TOKENS,
  } = params;

  const originalTokens = estimateMessagesTokens(priorContext);
  if (priorContext.length === 0 || originalTokens < triggerTokens) {
    return {
      compacted: false,
      priorContext,
      originalTokens,
      finalTokens: originalTokens,
    };
  }

  // Extract existing summary if present at index 0
  let existingSummary: string | null = null;
  let uncompacted: ContextMessage[] = priorContext;

  if (priorContext[0]?.displayName === COMPACTION_SUMMARY_LABEL) {
    existingSummary = priorContext[0].content;
    uncompacted = priorContext.slice(1);
  }

  const split = splitForRollingCompaction(uncompacted, {
    minKeepMessages: COMPACT_MIN_KEEP_MESSAGES,
    maxKeepTokens: COMPACT_MAX_KEEP_TOKENS,
    minCompactMessages: 2,
  });

  if (!split) {
    return {
      compacted: false,
      priorContext,
      originalTokens,
      finalTokens: originalTokens,
    };
  }

  // Only invoke compaction if the prefix being archived is non-trivial (>= 1,500 tokens)
  const compactableTokens = estimateMessagesTokens(split.toCompact);
  if (compactableTokens < 1500 && !existingSummary) {
    return {
      compacted: false,
      priorContext,
      originalTokens,
      finalTokens: originalTokens,
    };
  }

  try {
    const { summary } = await compactConversation({
      existingSummary,
      messages: split.toCompact,
      locale,
      fallbackModels,
    });

    const nextPriorContext: ContextMessage[] = [
      { role: 'user', content: summary, displayName: COMPACTION_SUMMARY_LABEL },
      ...split.toKeep,
    ];
    const finalTokens = estimateMessagesTokens(nextPriorContext);

    // Sanity guard: only adopt if compaction actually reduced context size
    if (finalTokens >= originalTokens) {
      logger.warn(
        `[COMPACT] Skipping pre-relay compaction because size did not shrink (${originalTokens} -> ${finalTokens})`
      );
      return {
        compacted: false,
        priorContext,
        originalTokens,
        finalTokens: originalTokens,
      };
    }

    logger.info(
      `[COMPACT] Pre-relay guardrail compacted ${split.toCompact.length} msgs ` +
        `(kept ${split.toKeep.length}): ${originalTokens} -> ${finalTokens} est. tokens`
    );

    return {
      compacted: true,
      priorContext: nextPriorContext,
      summary,
      throughTimestamp: split.throughTimestamp,
      throughId: split.throughId,
      originalTokens,
      finalTokens,
    };
  } catch (err) {
    // Non-fatal: fall back to hard per-model budget trimming inside the debate loop
    logger.warn('[COMPACT] Pre-relay compaction failed, falling back to budget trim:', err);
    return {
      compacted: false,
      priorContext,
      originalTokens,
      finalTokens: originalTokens,
    };
  }
}

/** Convenience helper to check active context tokens against a threshold. */
export function estimateActiveContextTokens(
  existingSummary: string | null | undefined,
  uncompactedMessages: Array<{ content: string; displayName?: string }>
): number {
  const summaryTokens = existingSummary ? estimateTokens(existingSummary) + 12 : 0;
  return summaryTokens + estimateMessagesTokens(uncompactedMessages);
}

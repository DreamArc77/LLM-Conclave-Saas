import {
  getCurrentDiscussionLabel,
  getInitialPropositionLabel,
  getUserRoleLabel,
} from '@/i18n/prompts';
import {
  estimateTokens,
  trimContextForBudget,
  type ContextMessage,
} from './tokens';
import type { ChatMessageItem, ContentPart } from '@/lib/providers/types';
import type { Locale } from '@/i18n';

/** Minimum cumulative token length before placing an explicit Anthropic/Gemini cache breakpoint. */
const MIN_CACHEABLE_PREFIX_TOKENS = 1024;
/** Maximum explicit cache breakpoints placed on immutable prefix blocks (Anthropic limit is 4). */
const MAX_CACHE_BREAKPOINTS = 2;

export interface CompletedRound {
  round: number;
  turns: ContextMessage[];
}

export interface BuildDebateMessagesParams {
  locale: Locale;
  query: string;
  priorContext: ContextMessage[];
  completedRounds: CompletedRound[];
  currentRoundTurns: ContextMessage[];
  /** Model's input token budget (undefined for uncapped BYOK). */
  inputBudget?: number;
  /** Estimated token count of the system prompt. */
  systemPromptTokens?: number;
  /**
   * Enable explicit `cacheControl` breakpoints on immutable prefix blocks.
   * Only turn on when `maxRounds > 1` so single-round calls never pay Anthropic's
   * 1.25× cache-write surcharge without a guaranteed round-2 read.
   */
  enableCacheControl: boolean;
}

export interface BuildDebateMessagesResult {
  messages: ChatMessageItem[];
  trimmed: boolean;
  originalTokens: number;
  finalTokens: number;
}

function getPriorContextLabel(locale: Locale): string {
  switch (locale) {
    case 'en':
      return 'Prior Conversation Context';
    case 'ja':
      return 'これまでの会話履歴';
    default:
      return '历史对话背景';
  }
}

function getRoundHeaderLabel(locale: Locale, roundIndex: number): string {
  const n = roundIndex + 1;
  switch (locale) {
    case 'en':
      return `Round ${n} Discussion`;
    case 'ja':
      return `第 ${n} ラウンドの議論`;
    default:
      return `第 ${n} 轮讨论`;
  }
}

/**
 * Format messages using canonical speaker labels (`User` or `displayName`) without
 * per-speaker rewriting so the transcript prefix remains byte-for-byte identical
 * across rounds and models — maximizing provider-side prompt cache hits.
 */
export function formatCanonicalTranscript(
  locale: Locale,
  messages: ContextMessage[]
): string {
  const userLabel = getUserRoleLabel(locale);
  return messages
    .map((m) => {
      const label = m.role === 'user' ? userLabel : (m.displayName || 'AI');
      return `${label}:\n${m.content}`;
    })
    .join('\n\n');
}

/**
 * Construct prompt-cache-friendly debate messages using round-boundary checkpointing:
 *
 * - Block 0 (Immutable): prior conversation context + current user query
 * - Blocks 1..R (Immutable): each completed debate round's turns
 * - Tail Block (Dynamic): earlier speakers in the currently active round
 *
 * When total tokens fit within `inputBudget`, earlier blocks never mutate from round
 * to round, enabling 50%–90% prompt-cache discounts across Anthropic, Gemini, OpenAI,
 * DeepSeek, Grok, and Qwen without altering any content or output style.
 *
 * If total tokens exceed `inputBudget`, falls back to `trimContextForBudget` to
 * strictly enforce the per-model cost cap.
 */
export function buildDebatePromptMessages(
  params: BuildDebateMessagesParams
): BuildDebateMessagesResult {
  const {
    locale,
    query,
    priorContext,
    completedRounds,
    currentRoundTurns,
    inputBudget,
    systemPromptTokens = 0,
    enableCacheControl,
  } = params;

  const isPureOpeningTurn =
    priorContext.length === 0 &&
    completedRounds.length === 0 &&
    currentRoundTurns.length === 0;

  // Single-round opening turn with no prior history: send the exact native user query.
  if (isPureOpeningTurn && !enableCacheControl) {
    const tokens = estimateTokens(query) + 12;
    if (!inputBudget || tokens + systemPromptTokens <= inputBudget) {
      return {
        messages: [{ role: 'user', content: query }],
        trimmed: false,
        originalTokens: tokens,
        finalTokens: tokens,
      };
    }
  }

  // Build immutable prefix blocks
  const propLabel = getInitialPropositionLabel(locale);
  const discussLabel = getCurrentDiscussionLabel(locale);
  const priorLabel = getPriorContextLabel(locale);

  const immutableTexts: string[] = [];

  if (priorContext.length > 0) {
    const priorTranscript = formatCanonicalTranscript(locale, priorContext);
    immutableTexts.push(
      `【${priorLabel}】：\n${priorTranscript}\n\n【${propLabel}】：${query}`
    );
  } else {
    immutableTexts.push(`【${propLabel}】：${query}`);
  }

  for (const completed of completedRounds) {
    if (completed.turns.length === 0) continue;
    const roundLabel = getRoundHeaderLabel(locale, completed.round);
    immutableTexts.push(
      `【${roundLabel}】：\n${formatCanonicalTranscript(locale, completed.turns)}`
    );
  }

  const tailText =
    currentRoundTurns.length > 0
      ? `【${discussLabel}】：\n${formatCanonicalTranscript(locale, currentRoundTurns)}`
      : null;

  const fullJoined = tailText
    ? [...immutableTexts, tailText].join('\n\n')
    : immutableTexts.join('\n\n');
  const fullTokens = estimateTokens(fullJoined) + 12;

  // Check hard input budget (including system prompt overhead)
  if (inputBudget && fullTokens + systemPromptTokens > inputBudget) {
    const flattened: ContextMessage[] = [
      ...priorContext,
      { role: 'user', content: query },
      ...completedRounds.flatMap((r) => r.turns),
      ...currentRoundTurns,
    ];
    const trimmed = trimContextForBudget(flattened, inputBudget, {
      systemPromptTokens: systemPromptTokens + 80,
      locale,
    });
    const content = `【${propLabel}】：${query}\n\n【${discussLabel}】：\n${formatCanonicalTranscript(locale, trimmed.messages)}`;
    return {
      messages: [{ role: 'user', content }],
      trimmed: true,
      originalTokens: fullTokens,
      finalTokens: estimateTokens(content) + 12,
    };
  }

  // Compute cache breakpoints on at most the last 2 immutable blocks whose cumulative
  // prefix meets the minimum cacheable threshold (1024 tokens).
  const breakpointIndices = new Set<number>();
  if (enableCacheControl && immutableTexts.length > 0) {
    const eligibleIndices: number[] = [];
    let cumulativeTokens = systemPromptTokens;
    for (let idx = 0; idx < immutableTexts.length; idx++) {
      cumulativeTokens += estimateTokens(immutableTexts[idx]);
      if (cumulativeTokens >= MIN_CACHEABLE_PREFIX_TOKENS) {
        eligibleIndices.push(idx);
      }
    }
    const chosen = eligibleIndices.slice(-MAX_CACHE_BREAKPOINTS);
    for (const idx of chosen) breakpointIndices.add(idx);
  }

  const parts: ContentPart[] = immutableTexts.map((text, idx) => ({
    // Add spacing between blocks so concatenated parts match `fullJoined` cleanly
    text: idx === 0 ? text : `\n\n${text}`,
    ...(breakpointIndices.has(idx) ? { cacheControl: true } : {}),
  }));

  if (tailText) {
    parts.push({ text: `\n\n${tailText}` });
  }

  return {
    messages: [
      {
        role: 'user',
        content: fullJoined,
        ...(breakpointIndices.size > 0 ? { parts } : {}),
      },
    ],
    trimmed: false,
    originalTokens: fullTokens,
    finalTokens: fullTokens,
  };
}

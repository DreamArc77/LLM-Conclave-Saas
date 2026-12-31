import fs from 'fs';
import path from 'path';
import { PRESET_DEFINITIONS, type PresetDefinition } from '@/config/preset-models';
import { PROVIDER_REGISTRY } from '@/lib/providers/registry';
import { truncationNote } from '@/lib/providers/truncation';
import { logger } from '@/lib/logger';
import { jobStore } from '@/lib/relay/job-store-factory';
import { isSaas } from '@/lib/flags';
import { createServerClient, createAdminClient } from '@/lib/supabase/server';
import { checkAndDeductCredits, refundCredits } from '@/lib/credits/deduct';
import { isPresetLocked } from '@/lib/credits/access';
import { syncUserPlanState } from '@/lib/credits/plan';
import { streamFromOpenAI } from '@/lib/providers/openai-adapter';
import { streamFromAnthropic } from '@/lib/providers/anthropic-adapter';
import { streamFromGemini } from '@/lib/providers/gemini-adapter';
import { MAX_ROUNDS_HARD_LIMIT } from '@/config/credit-packages';
import {
  estimateTokens,
  trimContextForBudget,
  truncateOversizedText,
  type ContextMessage,
} from '@/lib/context/tokens';
import { compactPriorContextIfNeeded } from '@/lib/context/compaction';
import { buildDebatePromptMessages, type CompletedRound } from '@/lib/context/prompt-blocks';
import { selectUtilityModel } from '@/lib/context/utility-model';
import { recordUsageLogs, type UsageLogEntry } from '@/lib/ops/usage-logger';
import {
  getDebateSystemPrompt,
  getUserRoleLabel,
  getParticipantSeparator,
  getDateLocaleString,
  getReportTemplate,
  getResearchMethod,
  getTokensLabel,
  getCreditCostLabel,
  getSummaryPromptFull,
} from '@/i18n/prompts';
import type { Locale } from '@/i18n';
import type { ProviderId } from '@/types/config';
import type { RelayUsageStats } from '@/types/chat';

export const dynamic = 'force-dynamic';

/** How long a user's "one active relay" slot is held before the TTL releases it. */
const RELAY_USER_LOCK_TTL_SEC = 20 * 60;
/** Fallback completion cap for presets without an explicit per-model value. */
const DEFAULT_DEBATE_MAX_OUTPUT_TOKENS = 6000;
/** Fallback prompt budget for presets without an explicit per-model value. */
const DEFAULT_DEBATE_MAX_INPUT_TOKENS = 48000;
/** Hard single-query cap for preset runs so pasted mega-documents can't blow budgets. */
const MAX_PRESET_USER_QUERY_TOKENS = 12000;
/** Input budget cap for summary / meeting minutes generation. */
const SUMMARY_MAX_INPUT_TOKENS = 48000;
/** Gemini summaries are cheap; keep enough room for the full meeting-minutes template. */
const SUMMARY_MAX_OUTPUT_TOKENS = 10000;
/** Default OpenRouter reasoning effort for preset debate turns (avoids marathon thinking). */
const DEFAULT_DEBATE_REASONING_EFFORT = 'low' as const;

interface RelayModelInput {
  id: string;
  modelId: string;
  providerId: string;
  displayName: string;
  apiKey?: string;
  isPreset?: boolean;
  baseUrl?: string;
}

interface RelayRequest {
  sessionId: string;
  query: string;
  maxRounds: number;
  models: RelayModelInput[];
  priorContext: ContextMessage[];
  locale?: Locale;
  generateReport?: boolean;
}

export async function POST(req: Request): Promise<Response> {
  let body: RelayRequest;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { sessionId, query, maxRounds: rawMaxRounds, models, priorContext, locale = 'zh-CN', generateReport = true } = body;
  const maxRounds = Math.min(rawMaxRounds, MAX_ROUNDS_HARD_LIMIT);

  if (!sessionId) {
    return new Response(JSON.stringify({ error: 'Missing sessionId' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!models || models.length === 0) {
    return new Response(JSON.stringify({ error: 'No models provided' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // SaaS mode: require authenticated user with at least 1 credit
  let saasUserId: string | null = null;
  let preDeductedCost = 0; // tracks upfront deduction so the finally block can refund the unused portion
  if (isSaas) {
    // Internal bypass: /api/agent/debate handles auth + billing itself
    const agentUserId = req.headers.get('x-agent-user-id');
    const agentSecret = req.headers.get('x-agent-secret');
    const internalSecret = process.env.INTERNAL_RELAY_SECRET;
    const isInternalAgent = !!(agentUserId && internalSecret && agentSecret === internalSecret);

    let requestUserId: string;
    if (isInternalAgent) {
      requestUserId = agentUserId as string;
      // Skip cookie auth + credit deduction — already handled by the caller
    } else {
      const supabase = await createServerClient();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      requestUserId = user.id;
    }
    saasUserId = requestUserId;

    // Sync subscription pass state (seeds welcome quota, handles expiry & yearly 30d refresh).
    const adminClient = createAdminClient();
    const planState = await syncUserPlanState(requestUserId, adminClient);
    const paidAccess = planState.unlocked;
    const lockedModels = models
      .filter((m) => m.isPreset && isPresetLocked(m.id, paidAccess))
      .map((m) => m.id);
    if (lockedModels.length > 0) {
      return new Response(JSON.stringify({
        error: 'SUBSCRIPTION_REQUIRED',
        lockedModels,
        topUpUrl: '/account',
      }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // One in-flight relay per user. This closes the concurrent pre-check/deduct race:
    // parallel requests can no longer all pass the balance check and overspend.
    const acquired = await jobStore.acquireUserLock(requestUserId, sessionId, RELAY_USER_LOCK_TTL_SEC);
    if (!acquired) {
      const activeSessionId = await jobStore.getUserLock(requestUserId);
      return new Response(JSON.stringify({
        error: 'DEBATE_ALREADY_RUNNING',
        activeSessionId,
      }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Internal agent path already pre-paid in /api/agent/debate.
    if (!isInternalAgent) {
      const currentBalance = planState.balance;

      // Pre-check: user must be able to afford the full expected session cost (maxRounds × per-round cost)
      const minRoundCost = models
        .filter((m) => m.isPreset)
        .reduce((sum, m) => {
          const preset = PRESET_DEFINITIONS.find((p) => p.id === m.id);
          return sum + (preset?.creditsPerRound ?? 0);
        }, 0);
      const totalExpectedCost = maxRounds * minRoundCost;

      if (currentBalance < Math.max(1, totalExpectedCost)) {
        await jobStore.releaseUserLock(requestUserId, sessionId);
        return new Response(JSON.stringify({
          error: 'CREDITS_INSUFFICIENT',
          required: totalExpectedCost,
          balance: currentBalance,
          planTier: planState.planTier,
          usagePercent: planState.usagePercent,
        }), {
          status: 402,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Pre-deduct the full expected cost upfront — unused portion is refunded in the finally block
      const preDeductResult = await checkAndDeductCredits({
        userId: requestUserId,
        cost: totalExpectedCost,
        relaySessionId: sessionId,
        supabase: adminClient,
      });
      if (!preDeductResult.ok) {
        await jobStore.releaseUserLock(requestUserId, sessionId);
        return new Response(JSON.stringify({
          error: 'CREDITS_INSUFFICIENT',
          required: totalExpectedCost,
          balance: preDeductResult.remaining,
          planTier: planState.planTier,
          usagePercent: planState.usagePercent,
        }), {
          status: 402,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      preDeductedCost = totalExpectedCost;
    }
  }

  // Create a job for this relay session. The relay runs independently of the HTTP connection.
  try {
    await jobStore.createJob(sessionId);
  } catch (err) {
    if (saasUserId) {
      try { await jobStore.releaseUserLock(saasUserId, sessionId); } catch { /* TTL will release it */ }
    }
    throw err;
  }
  const startTime = Date.now();

  // writeRelaySSE writes to the job store (buffered + broadcast to all SSE subscribers).
  // This continues even if the original client has disconnected.
  const writeRelaySSE = async (data: object) => {
    await jobStore.appendJobEvent(sessionId, data);
  };

  // Run the relay in a detached background task — NOT awaited.
  // The relay uses job.abort.signal to detect explicit stops (Stop button).
  // Client disconnects (req.signal) do NOT abort the relay.
  (async () => {
    let totalCreditCost = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedInputTokens = 0;
    const usageLogEntries: UsageLogEntry[] = [];
    const hasPresetModel = models.some((m) => m.isPreset);
    const safeQuery = hasPresetModel
      ? truncateOversizedText(query, MAX_PRESET_USER_QUERY_TOKENS, locale)
      : query;
    const incomingPrior = Array.isArray(priorContext) ? priorContext : [];
    // Per-call usage — reset before each model call, logged after
    let modelInputTokens = 0;
    let modelOutputTokens = 0;
    let modelCachedTokens = 0;
    let modelCacheWriteTokens = 0;
    const onUsage = (usage: {
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens?: number;
      cacheWriteTokens?: number;
    }) => {
      modelInputTokens += usage.inputTokens;
      modelOutputTokens += usage.outputTokens;
      modelCachedTokens += usage.cachedInputTokens ?? 0;
      modelCacheWriteTokens += usage.cacheWriteTokens ?? 0;
      totalInputTokens += usage.inputTokens;
      totalOutputTokens += usage.outputTokens;
      totalCachedInputTokens += usage.cachedInputTokens ?? 0;
    };

    // Per-model stats for the summary bubble
    const perModelStats: Record<string, {
      displayName: string; modelId: string;
      inputTokens: number; outputTokens: number;
      roundsCompleted: number; finishedEarly: boolean;
    }> = {};
    for (const m of models) {
      perModelStats[m.id] = { displayName: m.displayName, modelId: m.modelId, inputTokens: 0, outputTokens: 0, roundsCompleted: 0, finishedEarly: false };
    }

    try {
      // Server-side pre-relay compaction guardrail: catches legacy uncompacted sessions,
      // reloads before background compaction settled, or oversized client payloads.
      let effectivePriorContext: ContextMessage[] = incomingPrior;
      if (effectivePriorContext.length > 0) {
        const compactKeepalive = setInterval(async () => {
          try { await writeRelaySSE({ type: 'keepalive' }); } catch { /* job may be done */ }
        }, 12000);
        try {
          const preCompact = await compactPriorContextIfNeeded({
            priorContext: effectivePriorContext,
            locale,
            fallbackModels: models,
          });
          if (preCompact.compacted && preCompact.summary) {
            effectivePriorContext = preCompact.priorContext;
            await writeRelaySSE({
              type: 'compaction_applied',
              summary: preCompact.summary,
              throughTimestamp: preCompact.throughTimestamp,
              throughId: preCompact.throughId,
            });
          }
        } finally {
          clearInterval(compactKeepalive);
        }
      }

      const fullContext: ContextMessage[] = [
        ...effectivePriorContext,
        { role: 'user', content: safeQuery },
      ];
      const completedRounds: CompletedRound[] = [];
      const finishedModelIds = new Set<string>();

      outerLoop: for (let round = 0; round < maxRounds; round++) {
        if (await jobStore.isJobAborted(sessionId)) break;

        const activeModels = models.filter((m) => !finishedModelIds.has(m.id));
        if (activeModels.length === 0) break;

        const currentRoundTurns: ContextMessage[] = [];

        for (let i = 0; i < activeModels.length; i++) {
          if (await jobStore.isJobAborted(sessionId)) break outerLoop;

          const model = activeModels[i];
          const provider = PROVIDER_REGISTRY[model.providerId as ProviderId];
          if (!provider) {
            await writeRelaySSE({ type: 'error', message: `Unknown provider: ${model.providerId}` });
            return;
          }

          // Resolve API key
          let apiKey: string;
          let presetDef: PresetDefinition | undefined;
          if (model.isPreset) {
            presetDef = PRESET_DEFINITIONS.find((p) => p.id === model.id);
            if (!presetDef?.apiKey) {
              await writeRelaySSE({ type: 'error', message: `Preset not found or missing key: ${model.id}` });
              return;
            }
            apiKey = presetDef.apiKey;
          } else {
            if (!model.apiKey) {
              await writeRelaySSE({ type: 'error', message: `No API key for ${model.displayName}` });
              return;
            }
            apiKey = model.apiKey;
          }

          const baseUrl = model.baseUrl || provider.defaultBaseUrl;

          await writeRelaySSE({ type: 'model_start', modelIndex: i, displayName: model.displayName, round });

          // Reset per-call counters before each model
          modelInputTokens = 0;
          modelOutputTokens = 0;
          modelCachedTokens = 0;
          modelCacheWriteTokens = 0;

          const systemPrompt = buildDebateSystemPrompt(locale, model.displayName);
          const systemPromptTokens = estimateTokens(systemPrompt);
          // Per-model prompt budget for presets; BYOK keeps provider defaults uncapped.
          const inputBudget = presetDef
            ? (presetDef.maxInputTokens ?? DEFAULT_DEBATE_MAX_INPUT_TOKENS)
            : undefined;
          const maxTokens = presetDef
            ? (presetDef.maxOutputTokens ?? DEFAULT_DEBATE_MAX_OUTPUT_TOKENS)
            : undefined;
          const reasoningMaxTokens = presetDef?.reasoningMaxTokens;
          const reasoningEffort =
            presetDef && !reasoningMaxTokens
              ? (presetDef.reasoningEffort ?? DEFAULT_DEBATE_REASONING_EFFORT)
              : undefined;

          // Only emit explicit cache breakpoints when there is a subsequent round or
          // existing multi-turn conversation. On the final round of a first-turn debate,
          // keep Breakpoint #1 (90%-95% cache read hit) while omitting the trailing write
          // breakpoint so paid-write models (Claude / GPT-6 / Qwen) skip 1.25x surcharges.
          const hasMultiTurnHistory = effectivePriorContext.length > 0;
          const enableExplicitCache = maxRounds > 1 || hasMultiTurnHistory;
          const warmTrailingCache = round < maxRounds - 1 || hasMultiTurnHistory;

          const builtPrompt = buildDebatePromptMessages({
            locale,
            query: safeQuery,
            priorContext: effectivePriorContext,
            completedRounds,
            currentRoundTurns,
            currentModelName: model.displayName,
            inputBudget,
            systemPromptTokens,
            enableCacheControl: enableExplicitCache,
            warmTrailingCache,
          });
          if (builtPrompt.trimmed) {
            logger.warn(
              `[API/relay] Context trimmed model=${model.displayName} budget=${inputBudget} ` +
              `from=${builtPrompt.originalTokens} to=${builtPrompt.finalTokens} est. tokens`
            );
          }
          const messagesForModel = builtPrompt.messages;

          let fullContent = '';
          let fullThinking = '';
          let truncated = false;
          const writeSSE = async (data: { type: string; content?: string; message?: string }) => {
            if (data.type === 'thinking' && data.content) {
              fullThinking += data.content;
              await writeRelaySSE({ type: 'thinking', text: data.content });
            } else if (data.type === 'chunk' && data.content) {
              fullContent += data.content;
              await writeRelaySSE({ type: 'content', text: data.content });
            }
          };
          const onFinish = (result: { truncated: boolean }) => {
            truncated = result.truncated;
          };

          // Keepalive: keeps the SSE connection alive on iOS Safari (~30s idle timeout)
          const modelKeepaliveTimer = setInterval(async () => {
            try { await writeRelaySSE({ type: 'keepalive' }); } catch { /* job may be done */ }
          }, 12000);

          try {
            switch (provider.protocol) {
              case 'openai-compatible':
                await streamFromOpenAI({ apiKey, baseUrl, model: model.modelId, system: systemPrompt, messages: messagesForModel, writeSSE, onUsage, maxTokens, reasoningMaxTokens, reasoningEffort, cacheUserKey: sessionId, onFinish });
                break;
              case 'anthropic':
                await streamFromAnthropic({ apiKey, baseUrl, model: model.modelId, system: systemPrompt, messages: messagesForModel, writeSSE, onUsage, maxTokens, onFinish });
                break;
              case 'google-gemini':
                await streamFromGemini({ apiKey, baseUrl, model: model.modelId, system: systemPrompt, messages: messagesForModel, writeSSE, onUsage, maxTokens, onFinish });
                break;
              default:
                await writeRelaySSE({ type: 'error', message: `Unknown protocol: ${provider.protocol}` });
                return;
            }
          } catch (err) {
            clearInterval(modelKeepaliveTimer);
            if (await jobStore.isJobAborted(sessionId)) return;
            logger.error(`[API/relay] Model error (${model.displayName}):`, err);
            usageLogEntries.push({
              sessionId,
              userId: saasUserId,
              modelId: model.modelId,
              displayName: model.displayName,
              taskType: 'debate',
              inputTokens: modelInputTokens,
              outputTokens: modelOutputTokens,
              cachedTokens: modelCachedTokens,
              cacheWriteTokens: modelCacheWriteTokens,
              truncated: false,
              isError: true,
            });
            // Isolate per-model upstream failures (e.g. rate limit / transient provider error):
            // notify client with a soft per-model notice (never leaking raw backend error details),
            // skip charging credits for this model (refunded automatically in finally), and continue.
            await writeRelaySSE({
              type: 'model_error',
              round,
              modelIndex: i,
              modelId: model.modelId,
              providerId: model.providerId,
              displayName: model.displayName,
            });
            continue;
          } finally {
            clearInterval(modelKeepaliveTimer);
          }

          // Detect and strip [FINISH]
          const finished = /\[FINISH\]/i.test(fullContent);
          const content = fullContent.replace(/\s*\[FINISH\]\s*/gi, '').trim();
          const displayContent = truncated ? `${content}${truncationNote(locale)}` : content;

          const thinking = fullThinking.trim() || undefined;

          if (finished) finishedModelIds.add(model.id);

          // Include round and modelIndex so client can build deterministic message IDs
          await writeRelaySSE({
            type: 'model_done',
            round,
            modelIndex: i,
            modelId: model.modelId,
            providerId: model.providerId,
            displayName: model.displayName,
            content: displayContent,
            ...(thinking ? { thinking } : {}),
            finished,
            truncated,
          });

          logger.info(
            `[TOKEN] session=${sessionId} round=${round + 1}/${maxRounds} model=${model.displayName}(${model.modelId})` +
            ` in=${modelInputTokens} cached=${modelCachedTokens} cacheWrite=${modelCacheWriteTokens} out=${modelOutputTokens} total=${modelInputTokens + modelOutputTokens}` +
            ` maxOut=${maxTokens} truncated=${truncated}`
          );

          usageLogEntries.push({
            sessionId,
            userId: saasUserId,
            modelId: model.modelId,
            displayName: model.displayName,
            taskType: 'debate',
            inputTokens: modelInputTokens,
            outputTokens: modelOutputTokens,
            cachedTokens: modelCachedTokens,
            cacheWriteTokens: modelCacheWriteTokens,
            truncated,
            isError: false,
          });

          if (perModelStats[model.id]) {
            perModelStats[model.id].inputTokens += modelInputTokens;
            perModelStats[model.id].outputTokens += modelOutputTokens;
            perModelStats[model.id].roundsCompleted += 1;
            if (finished) perModelStats[model.id].finishedEarly = true;
          }

          // Accumulate per-model credit cost
          if (model.isPreset) {
            const preset = PRESET_DEFINITIONS.find((p) => p.id === model.id);
            if (preset) totalCreditCost += preset.creditsPerRound;
          }

          if (content.length > 0) {
            const turnMsg: ContextMessage = { role: 'assistant', content, displayName: model.displayName };
            currentRoundTurns.push(turnMsg);
            fullContext.push(turnMsg);
          }
        }

        if (currentRoundTurns.length > 0) {
          completedRounds.push({ round, turns: currentRoundTurns });
        }

        if (finishedModelIds.size === models.length) break;
      }

      // Generate meeting minutes — only skip if explicitly stopped or report disabled
      if (!(await jobStore.isJobAborted(sessionId)) && generateReport !== false) {
        const refund = isSaas ? Math.max(0, preDeductedCost - totalCreditCost) : 0;
        const usageStats: RelayUsageStats = {
          models: Object.values(perModelStats),
          totalInputTokens,
          totalOutputTokens,
          creditCost: totalCreditCost,
          refund,
          maxRounds,
        };
        await generateSummary(models, fullContext, safeQuery, startTime, locale, writeRelaySSE, totalCreditCost, usageStats, (entry) => {
          usageLogEntries.push({ ...entry, sessionId, userId: saasUserId });
        });
      }

      logger.info(
        `[TOKEN] session=${sessionId} TOTAL in=${totalInputTokens} cached=${totalCachedInputTokens} out=${totalOutputTokens}` +
        ` sum=${totalInputTokens + totalOutputTokens} credits=${totalCreditCost}`
      );
      // Spending is final here (summary done). Release the user slot before signalling
      // completion so an immediate follow-up turn does not collide with this run.
      if (isSaas && saasUserId) {
        try { await jobStore.releaseUserLock(saasUserId, sessionId); } catch { /* TTL will release it */ }
      }
      await writeRelaySSE({ type: 'relay_done', totalInputTokens, totalOutputTokens });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      logger.error('[API/relay] Unexpected error:', err);
      try {
        await writeRelaySSE({ type: 'error', message });
      } catch { /* job emitter may be gone */ }
    } finally {
      // Persist token & cost telemetry in one batch (best-effort, never blocks/throws)
      if (usageLogEntries.length > 0) {
        await recordUsageLogs(usageLogEntries);
      }

      // Refund the unused portion of the pre-deducted cost (early exit, user stop, fewer rounds)
      if (isSaas && saasUserId && preDeductedCost > totalCreditCost) {
        try {
          const adminClient = createAdminClient();
          await refundCredits({
            userId: saasUserId,
            amount: preDeductedCost - totalCreditCost,
            relaySessionId: sessionId,
            supabase: adminClient,
          });
        } catch (err) {
          logger.error('[API/relay] Credit refund failed:', err);
        }
      }

      try {
        await writeRelaySSE({ type: 'done' });
      } catch {}
      const wasAborted = await jobStore.isJobAborted(sessionId);
      await jobStore.finishJob(sessionId, wasAborted ? 'error' : 'done');
      // Release the per-user slot as soon as the relay settles.
      if (isSaas && saasUserId) {
        try { await jobStore.releaseUserLock(saasUserId, sessionId); } catch { /* TTL will release it */ }
      }
    }
  })();

  // Return SSE stream that reads from the job store.
  // If this client disconnects, the relay continues and a reconnecting client can
  // use GET /api/relay/events?sessionId=xxx to resume.
  return jobStore.createJobSSEStream(sessionId, 0);
}

async function generateSummary(
  models: RelayModelInput[],
  fullContext: ContextMessage[],
  originalQuery: string,
  startTime: number,
  locale: Locale,
  writeRelaySSE: (data: object) => Promise<void>,
  creditCost: number,
  usageStats?: RelayUsageStats,
  onSummaryUsage?: (entry: Omit<UsageLogEntry, 'sessionId' | 'userId'>) => void
): Promise<void> {
  const summaryModel = selectUtilityModel('report', models);
  if (!summaryModel) {
    logger.warn('[API/relay] No model available for summary generation');
    return;
  }

  // Get template: locale-specific inline for EN/JA, or read zh-CN file from disk
  let templateContent: string;
  const inlineTemplate = getReportTemplate(locale);
  if (inlineTemplate) {
    templateContent = inlineTemplate;
  } else {
    const templatePath = path.join(process.cwd(), 'src', 'AI智囊团专题研讨交付MD.md');
    try {
      templateContent = fs.readFileSync(templatePath, 'utf-8');
    } catch {
      logger.warn('[API/relay] Report template file not found, skipping summary');
      return;
    }
  }

  const userLabel = getUserRoleLabel(locale);
  const separator = getParticipantSeparator(locale);
  const dateLocale = getDateLocaleString(locale);

  const boundedContext = trimContextForBudget(fullContext, SUMMARY_MAX_INPUT_TOKENS, { locale });
  if (boundedContext.trimmed) {
    logger.warn(
      `[API/relay] Summary transcript trimmed from=${boundedContext.originalTokens} to=${boundedContext.finalTokens} est. tokens`
    );
  }

  const conversation = boundedContext.messages
    .map((m) => {
      const label = m.role === 'user' ? userLabel : (m.displayName || 'AI');
      return `${label}:\n${m.content}`;
    })
    .join('\n\n');

  const participatingModels = [
    ...new Set(
      fullContext
        .filter((m) => m.role === 'assistant')
        .map((m) => m.displayName || 'AI')
    ),
  ].join(separator);

  const elapsedSec = Math.round((Date.now() - startTime) / 1000);
  const totalChars = fullContext.reduce((sum, m) => sum + m.content.length, 0);
  const estimatedTokens = Math.round(totalChars / 2);

  const dateStr = new Date().toLocaleString(dateLocale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

  // Pre-inject metadata so the AI doesn't need to format/replace them
  const researchMethod = getResearchMethod(locale, participatingModels, elapsedSec);
  const topicShort = originalQuery.slice(0, 30) + (originalQuery.length > 30 ? '...' : '');
  const filledTemplate = templateContent
    .replace('{{会议简要主题}}', topicShort)
    .replace('{{会议主题}}', originalQuery)
    .replace('{{获取当前时间}}', dateStr)
    .replace('{{估算全场对话的总Token消耗}}', getTokensLabel(locale, estimatedTokens))
    .replace('{{本次credit消耗}}', getCreditCostLabel(locale, creditCost))
    .replace(/\{\{请根据全场对话记录进行提炼。[\s\S]*?\}\}/, researchMethod);

  const summaryPrompt = getSummaryPromptFull(locale, filledTemplate, conversation);

  // Send summary_start so the client switches to summary accumulation mode
  await writeRelaySSE({ type: 'summary_start' });

  const writeSSE = async (data: { type: string; content?: string; message?: string }) => {
    if (data.type === 'chunk' && data.content) {
      await writeRelaySSE({ type: 'content', text: data.content });
    }
  };

  // Keepalive during summary generation
  const keepaliveTimer = setInterval(async () => {
    try {
      await writeRelaySSE({ type: 'keepalive' });
    } catch { /* job may be done */ }
  }, 12000);

  try {
    let truncated = false;
    let summaryIn = 0;
    let summaryOut = 0;
    let summaryCached = 0;
    let summaryCacheWrite = 0;
    const onUsage = (u: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheWriteTokens?: number }) => {
      summaryIn += u.inputTokens;
      summaryOut += u.outputTokens;
      summaryCached += u.cachedInputTokens ?? 0;
      summaryCacheWrite += u.cacheWriteTokens ?? 0;
    };
    const onFinish = (result: { truncated: boolean }) => {
      truncated = result.truncated;
    };
    const summaryMaxTokens = summaryModel.isPreset ? SUMMARY_MAX_OUTPUT_TOKENS : undefined;
    switch (summaryModel.protocol) {
      case 'openai-compatible':
        await streamFromOpenAI({ apiKey: summaryModel.apiKey, baseUrl: summaryModel.baseUrl, model: summaryModel.modelId, messages: [{ role: 'user', content: summaryPrompt }], writeSSE, onUsage, maxTokens: summaryMaxTokens, reasoningEnabled: false, onFinish });
        break;
      case 'anthropic':
        await streamFromAnthropic({ apiKey: summaryModel.apiKey, baseUrl: summaryModel.baseUrl, model: summaryModel.modelId, messages: [{ role: 'user', content: summaryPrompt }], writeSSE, onUsage, maxTokens: summaryMaxTokens, onFinish });
        break;
      case 'google-gemini':
        await streamFromGemini({ apiKey: summaryModel.apiKey, baseUrl: summaryModel.baseUrl, model: summaryModel.modelId, messages: [{ role: 'user', content: summaryPrompt }], writeSSE, onUsage, maxTokens: summaryMaxTokens, onFinish });
        break;
    }
    onSummaryUsage?.({
      modelId: summaryModel.modelId,
      displayName: summaryModel.displayName,
      taskType: 'summary',
      inputTokens: summaryIn,
      outputTokens: summaryOut,
      cachedTokens: summaryCached,
      cacheWriteTokens: summaryCacheWrite,
      truncated,
      isError: false,
    });
    if (truncated) {
      logger.warn('[API/relay] Summary hit the output cap:', { model: summaryModel.modelId, maxTokens: summaryMaxTokens ?? 'default' });
      await writeRelaySSE({ type: 'content', text: truncationNote(locale) });
    }
  } catch (err) {
    clearInterval(keepaliveTimer);
    logger.error('[API/relay] Summary generation failed:', err);
    return;
  }

  clearInterval(keepaliveTimer);

  const dateStrForFile = new Date().toISOString().slice(0, 10);
  const filename = `ai-council-${dateStrForFile}.pdf`;
  const topic = originalQuery.slice(0, 20) + (originalQuery.length > 20 ? '…' : '');

  // markdown is omitted — client accumulates it from content events
  await writeRelaySSE({
    type: 'summary_done',
    elapsedSec,
    filename,
    topic,
    usageStats,
  });
}

function buildDebateSystemPrompt(locale: Locale, modelDisplayName: string): string {
  return getDebateSystemPrompt(locale, modelDisplayName);
}

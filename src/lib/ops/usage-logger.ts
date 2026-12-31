import { isSaas } from '@/lib/flags';
import { logger } from '@/lib/logger';
import { createAdminClient } from '@/lib/supabase/server';

export type UsageTaskType = 'debate' | 'summary' | 'compact' | 'vote';

export interface UsageLogEntry {
  sessionId: string;
  userId?: string | null;
  modelId: string;
  displayName?: string | null;
  taskType: UsageTaskType;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  truncated?: boolean;
  isError?: boolean;
}

interface ModelPricePer1M {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Live OpenRouter list pricing in USD per 1M tokens for preset models.
 * Used to estimate per-call API cost cleanly alongside OpenRouter's real account totals.
 */
const MODEL_PRICING_PER_1M: Record<string, ModelPricePer1M> = {
  'deepseek/deepseek-v4.1-flash-1214': { input: 0.019, output: 0.13, cacheRead: 0.005, cacheWrite: 0.019 },
  'anthropic/claude-haiku-5.5': { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
  'openai/gpt-6-luna-pro': { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
  'google/gemini-4-neon': { input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 3.0 },
  'openai/gpt-6.2-sol-pro': { input: 2.0, output: 10.0, cacheRead: 0.10, cacheWrite: 2.5 },
  'anthropic/claude-opus-5.5': { input: 4.0, output: 20.0, cacheRead: 0.20, cacheWrite: 5.0 },
  'openai/gpt-6.3-astra': { input: 8.0, output: 40.0, cacheRead: 0.40, cacheWrite: 10.0 },
  'anthropic/claude-fable-5.2': { input: 8.0, output: 40.0, cacheRead: 0.20, cacheWrite: 10.0 },
  'x-ai/grok-4.7': { input: 2.0, output: 6.0, cacheRead: 0.50, cacheWrite: 2.0 },
  'minimax/minimax-m4': { input: 0.80, output: 3.10, cacheRead: 0.05, cacheWrite: 0.80 },
  'moonshotai/kimi-k3.1-pro': { input: 0.23, output: 8.10, cacheRead: 0.117, cacheWrite: 0.23 },
  'qwen/qwen4-max': { input: 1.425, output: 4.275, cacheRead: 0.07125, cacheWrite: 1.78125 },
};

export function estimateCallCostUsd(params: {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
}): number {
  const price = MODEL_PRICING_PER_1M[params.modelId.toLowerCase()];
  if (!price) return 0;

  const input = Math.max(0, params.inputTokens || 0);
  const output = Math.max(0, params.outputTokens || 0);
  const cached = Math.min(input, Math.max(0, params.cachedTokens || 0));
  const remainingAfterCached = Math.max(0, input - cached);
  const cacheWrite = Math.min(remainingAfterCached, Math.max(0, params.cacheWriteTokens || 0));
  const uncachedInput = Math.max(0, remainingAfterCached - cacheWrite);

  const usd =
    (uncachedInput * price.input +
      cached * price.cacheRead +
      cacheWrite * price.cacheWrite +
      output * price.output) /
    1_000_000;

  return Math.round(usd * 1_000_000) / 1_000_000;
}

/**
 * Best-effort batch insert of model token/cost telemetry into `public.relay_usage_logs`.
 * Never throws so user debates are never affected by telemetry DB hiccups.
 */
export async function recordUsageLogs(entries: UsageLogEntry[]): Promise<void> {
  if (!isSaas || entries.length === 0) return;
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return;

  try {
    const admin = createAdminClient();
    const rows = entries.map((e) => {
      const inputTokens = Math.max(0, Math.round(e.inputTokens || 0));
      const outputTokens = Math.max(0, Math.round(e.outputTokens || 0));
      const cachedTokens = Math.max(0, Math.round(e.cachedTokens || 0));
      const cacheWriteTokens = Math.max(0, Math.round(e.cacheWriteTokens || 0));
      return {
        session_id: e.sessionId,
        user_id: e.userId ?? null,
        model_id: e.modelId,
        display_name: e.displayName ?? null,
        task_type: e.taskType,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cached_tokens: cachedTokens,
        cache_write_tokens: cacheWriteTokens,
        estimated_cost_usd: estimateCallCostUsd({
          modelId: e.modelId,
          inputTokens,
          outputTokens,
          cachedTokens,
          cacheWriteTokens,
        }),
        truncated: Boolean(e.truncated),
        is_error: Boolean(e.isError),
      };
    });

    const { error } = await admin.from('relay_usage_logs').insert(rows);
    if (error) {
      logger.warn('[UsageLogger] Failed to persist relay_usage_logs:', error.message);
    }
  } catch (err) {
    logger.warn('[UsageLogger] Unexpected error persisting usage logs:', err);
  }
}

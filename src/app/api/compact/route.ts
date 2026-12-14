import { logger } from '@/lib/logger';
import { requireApiUser } from '@/lib/auth/api-auth';
import { compactConversation } from '@/lib/context/compaction';
import type { ContextMessage } from '@/lib/context/tokens';
import type { UtilityModelCandidate } from '@/lib/context/utility-model';
import type { Locale } from '@/i18n';

export const dynamic = 'force-dynamic';

interface CompactRequest {
  existingSummary?: string | null;
  messages: ContextMessage[];
  locale?: Locale;
  /** Optional BYOK fallback model for self-hosted OSS deployments without server preset keys. */
  fallbackModel?: UtilityModelCandidate;
}

export async function POST(req: Request): Promise<Response> {
  const auth = await requireApiUser();
  if (!auth.ok) return auth.response;

  let body: CompactRequest;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { existingSummary, messages, locale, fallbackModel } = body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return new Response(JSON.stringify({ error: 'No messages' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Only pass caller-provided fallback when it's a non-preset BYOK key (never allow SSRF on presets)
  const safeFallbacks: UtilityModelCandidate[] | undefined =
    fallbackModel && !fallbackModel.isPreset && fallbackModel.apiKey
      ? [fallbackModel]
      : undefined;

  try {
    const result = await compactConversation({
      existingSummary: existingSummary ?? null,
      messages,
      locale,
      fallbackModels: safeFallbacks,
    });

    return new Response(
      JSON.stringify({
        summary: result.summary,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      }),
      {
        headers: { 'Content-Type': 'application/json' },
      }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'LLM call failed';
    if (message.includes('No model available')) {
      logger.warn('[API/compact] No model available for compaction');
      return new Response(JSON.stringify({ error: 'No model available' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    logger.error('[API/compact] Compaction LLM call failed:', err);
    return new Response(JSON.stringify({ error: 'LLM call failed' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

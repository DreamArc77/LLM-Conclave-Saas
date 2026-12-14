import { streamFromOpenAI } from '@/lib/providers/openai-adapter';
import { streamFromAnthropic } from '@/lib/providers/anthropic-adapter';
import { streamFromGemini } from '@/lib/providers/gemini-adapter';
import { PRESET_DEFINITIONS } from '@/config/preset-models';
import { logger } from '@/lib/logger';
import { truncationNoteBilingual } from '@/lib/providers/truncation';
import { isSaas } from '@/lib/flags';
import { createServerClient, createAdminClient } from '@/lib/supabase/server';
import { hasPaidAccess, isPresetLocked } from '@/lib/credits/access';
import { estimateTokens, trimContextForBudget } from '@/lib/context/tokens';
import type { ChatProxyRequest } from '@/types/api';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const presetId = req.headers.get('x-preset-id');
  let apiKey = req.headers.get('x-api-key');
  let baseUrl: string | null = req.headers.get('x-base-url');

  const preset = presetId
    ? PRESET_DEFINITIONS.find((p) => p.id === presetId)
    : undefined;

  if (presetId) {
    apiKey = preset ? (preset.apiKey || null) : null;
    // Presets always use the operator-configured endpoint — never the client header.
    // This prevents using the server as an SSRF proxy with the platform key.
    baseUrl = preset?.baseUrl ?? null;
  }

  if (isSaas) {
    const supabase = await createServerClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (preset) {
      const paidAccess = await hasPaidAccess(user.id, createAdminClient());
      if (isPresetLocked(preset.id, paidAccess)) {
        return new Response(JSON.stringify({
          error: 'SUBSCRIPTION_REQUIRED',
          lockedModels: [preset.id],
          topUpUrl: '/account',
        }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
  }

  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'Missing API key' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let body: ChatProxyRequest;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { provider, model, messages, system } = body;

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  const writeSSE = async (data: object) => {
    await writer.write(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
  };

  // Run streaming in background — do NOT await
  (async () => {
    try {
      console.log(`[API/chat] provider=${provider} model=${model}`);
      let truncated = false;
      const onFinish = (result: { truncated: boolean }) => {
        truncated = result.truncated;
      };
      // Presets are platform-paid and capped on both input and output; BYOK calls keep provider defaults.
      const maxTokens = preset ? 24000 : undefined;
      const effectiveMessages = preset
        ? trimContextForBudget(messages, preset.maxInputTokens ?? 40000, {
            systemPromptTokens: system ? estimateTokens(system) : 0,
          }).messages
        : messages;
      switch (provider) {
        case 'openai-compatible':
          await streamFromOpenAI({ apiKey, baseUrl: baseUrl ?? undefined, model, system, messages: effectiveMessages, writeSSE, maxTokens, onFinish });
          break;
        case 'anthropic':
          await streamFromAnthropic({ apiKey, baseUrl: baseUrl ?? undefined, model, system, messages: effectiveMessages, writeSSE, maxTokens, onFinish });
          break;
        case 'google-gemini':
          await streamFromGemini({ apiKey, baseUrl: baseUrl ?? undefined, model, system, messages: effectiveMessages, writeSSE, maxTokens, onFinish });
          break;
        default:
          await writeSSE({ type: 'error', message: `Unknown provider: ${provider}` });
      }
      if (truncated) {
        console.warn(`[API/chat] Output truncated for ${model} at ${maxTokens ?? 'default'} tokens`);
        await writeSSE({ type: 'chunk', content: truncationNoteBilingual() });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      logger.error(`[API/chat] Error for ${provider}/${model}:`, err);
      try {
        await writeSSE({ type: 'error', message });
      } catch {
        // Writer may already be closed if client disconnected
      }
    } finally {
      try {
        await writeSSE({ type: 'done' });
        await writer.close();
      } catch {
        // Writer may already be closed
      }
    }
  })();

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    },
  });
}

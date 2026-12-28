import OpenAI from 'openai';
import { isTruncatedFinishReason } from './truncation';
import type { ChatMessageItem, ReasoningEffort, StreamParams, StreamResult } from './types';

/** OpenRouter-only reasoning controls, not part of the OpenAI SDK type. */
type OpenRouterReasoning = { max_tokens?: number; effort?: ReasoningEffort; enabled?: boolean };

type OpenRouterReasoningDetail = {
  type?: string;
  text?: string;
  summary?: string;
};

type ExtendedDelta = OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta & {
  reasoning?: string | null;
  reasoning_content?: string | null;
  reasoning_details?: OpenRouterReasoningDetail[] | null;
};

function extractReasoningDelta(delta: ExtendedDelta | undefined): string {
  if (!delta) return '';
  if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
    return delta.reasoning;
  }
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
    return delta.reasoning_content;
  }
  if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) {
    let out = '';
    for (const item of delta.reasoning_details) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'reasoning.summary' && typeof item.summary === 'string') {
        out += item.summary;
      } else if (item.type === 'reasoning.text' && typeof item.text === 'string') {
        out += item.text;
      }
    }
    return out;
  }
  return '';
}

type OpenRouterTextPart = {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral' };
  prompt_cache_breakpoint?: { mode: 'explicit' };
};

type OpenRouterPromptCacheOptions = {
  mode: 'explicit' | 'implicit';
  ttl?: '30m' | '12h';
};

type ExplicitCacheStyle = 'anthropic' | 'openai' | null;

/**
 * OpenAI GPT-5.6+ and GPT-6+ bill 1.25x on automatic cache writes even for one-off
 * prompts. Passing `prompt_cache_options: { mode: 'explicit' }` restricts cache
 * writes strictly to blocks marked with `prompt_cache_breakpoint`, eliminating
 * wasted 1.25x writes on 1-round turns, final-round deltas, and utility calls
 * while achieving 90%–95% read hits on aligned multi-round/multi-turn prefixes.
 */
function isOpenAiPaidCacheWriteModel(model: string): boolean {
  return /^openai\/gpt-(?:5\.[6-9]|[6-9])/.test(model.toLowerCase());
}

/**
 * Determine which explicit block-level prompt-caching syntax to emit on OpenRouter:
 * - `'anthropic'`: Anthropic Claude & Alibaba Qwen (`cache_control: { type: 'ephemeral' }`)
 * - `'openai'`: OpenAI GPT-5.6+ / GPT-6+ (`prompt_cache_options: { mode: 'explicit' }` +
 *   `prompt_cache_breakpoint: { mode: 'explicit' }`)
 * - `null`: Implicit zero-write-fee providers (Google Gemini, DeepSeek, Grok, Kimi, MiniMax)
 *   which cache plain append-only prompts automatically when sticky-routed via `session_id`.
 */
function getOpenRouterExplicitCacheStyle(
  baseUrl: string | null | undefined,
  model: string
): ExplicitCacheStyle {
  if (!baseUrl || !baseUrl.includes('openrouter.ai')) return null;
  const lower = model.toLowerCase();
  if (lower.startsWith('anthropic/') || lower.startsWith('qwen/')) return 'anthropic';
  if (isOpenAiPaidCacheWriteModel(lower)) return 'openai';
  return null;
}

function formatMessageForOpenAI(
  m: ChatMessageItem,
  cacheStyle: ExplicitCacheStyle
): OpenAI.Chat.Completions.ChatCompletionMessageParam {
  if (cacheStyle && m.parts && m.parts.length > 0 && m.role === 'user') {
    const hasAnyBreakpoint = m.parts.some((p) => p.cacheControl);
    if (hasAnyBreakpoint) {
      const contentParts: OpenRouterTextPart[] = m.parts.map((p) => {
        if (!p.cacheControl) return { type: 'text', text: p.text };
        return cacheStyle === 'openai'
          ? { type: 'text', text: p.text, prompt_cache_breakpoint: { mode: 'explicit' as const } }
          : { type: 'text', text: p.text, cache_control: { type: 'ephemeral' as const } };
      });
      return {
        role: 'user',
        content: contentParts as unknown as OpenAI.Chat.Completions.ChatCompletionContentPart[],
      };
    }
  }
  return { role: m.role, content: m.content };
}

export async function streamFromOpenAI({
  apiKey,
  baseUrl,
  model,
  system,
  messages,
  writeSSE,
  onUsage,
  maxTokens,
  reasoningMaxTokens,
  reasoningEffort,
  reasoningEnabled,
  cacheUserKey,
  onFinish,
}: StreamParams): Promise<StreamResult> {
  const client = new OpenAI({
    apiKey,
    baseURL: baseUrl || 'https://api.openai.com/v1',
  });

  const isOpenRouter = Boolean(baseUrl && baseUrl.includes('openrouter.ai'));
  const explicitCacheStyle = getOpenRouterExplicitCacheStyle(baseUrl, model);
  const safeSessionId = cacheUserKey ? cacheUserKey.slice(0, 256) : undefined;

  const buildParams = (
    enableCacheControls: boolean,
    enableReasoning: boolean
  ): OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming & {
    reasoning?: OpenRouterReasoning;
    include_reasoning?: boolean;
    session_id?: string;
    prompt_cache_key?: string;
    prompt_cache_options?: OpenRouterPromptCacheOptions;
  } => {
    const activeCacheStyle: ExplicitCacheStyle = enableCacheControls ? explicitCacheStyle : null;
    const formattedMessages = messages.map((m) =>
      formatMessageForOpenAI(m, activeCacheStyle)
    );
    const fullMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = system
      ? [{ role: 'system' as const, content: system }, ...formattedMessages]
      : formattedMessages;

    // OpenRouter forbids sending both `effort` and `max_tokens` together.
    // When `reasoningEnabled === false`, explicitly disable thinking so utility
    // tasks (e.g. compaction) don't exhaust max_tokens on internal reasoning.
    const reasoningParam: OpenRouterReasoning | undefined = enableReasoning
      ? reasoningEnabled === false
        ? { enabled: false }
        : reasoningMaxTokens
          ? { max_tokens: reasoningMaxTokens }
          : reasoningEffort
            ? { effort: reasoningEffort }
            : undefined
      : undefined;

    return {
      model,
      messages: fullMessages,
      stream: true,
      ...(onUsage ? { stream_options: { include_usage: true } } : {}),
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      ...(safeSessionId ? { user: safeSessionId } : {}),
      // OpenRouter sticky provider routing activates immediately from Request #1 when
      // `session_id` is provided (instead of hashing a mutating first user message),
      // preventing provider hops on multi-provider models (Astra, Gemini, Claude, etc.).
      ...(enableCacheControls && isOpenRouter && safeSessionId
        ? { session_id: safeSessionId }
        : {}),
      // Direct OpenAI endpoints (non-OpenRouter BYOK) use `prompt_cache_key` directly.
      ...(enableCacheControls && !isOpenRouter && safeSessionId && model.toLowerCase().includes('gpt')
        ? { prompt_cache_key: safeSessionId.slice(0, 64) }
        : {}),
      // Disable OpenAI GPT-5.6+/6+ automatic 1.25x cache writes unless explicitly marked.
      ...(activeCacheStyle === 'openai'
        ? { prompt_cache_options: { mode: 'explicit' as const } }
        : {}),
      ...(reasoningParam ? { reasoning: reasoningParam } : {}),
      ...(!reasoningParam && enableReasoning && isOpenRouter && reasoningEnabled !== false
        ? { include_reasoning: true }
        : {}),
    };
  };

  const hasExplicitCacheControls = Boolean(
    (isOpenRouter && safeSessionId) ||
    explicitCacheStyle === 'openai' ||
    (explicitCacheStyle && messages.some((m) => !!(m.parts && m.parts.some((p) => p.cacheControl) && m.role === 'user')))
  );

  const shouldSendReasoning = Boolean(
    isOpenRouter || reasoningMaxTokens || reasoningEffort || reasoningEnabled !== undefined
  );

  let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
  try {
    stream = await client.chat.completions.create(buildParams(hasExplicitCacheControls, shouldSendReasoning));
  } catch (err) {
    // Safety fallback: if an upstream provider rejects cache or reasoning params with 400,
    // retry seamlessly with plain-string messages so user debates never fail.
    const status = (err as { status?: number })?.status;
    if ((hasExplicitCacheControls || shouldSendReasoning) && status === 400) {
      stream = await client.chat.completions.create(buildParams(false, false));
    } else {
      throw err;
    }
  }

  let finishReason: string | undefined;
  for await (const chunk of stream) {
    const delta = chunk.choices?.[0]?.delta as ExtendedDelta | undefined;
    const thinking = extractReasoningDelta(delta);
    if (thinking) {
      await writeSSE({ type: 'thinking', content: thinking });
    }
    const content = delta?.content;
    if (content) {
      await writeSSE({ type: 'chunk', content });
    }
    const reason = chunk.choices?.[0]?.finish_reason;
    if (reason) finishReason = reason;
    if (chunk.usage && onUsage) {
      const usageRaw = chunk.usage as unknown as {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
      onUsage({
        inputTokens: usageRaw.prompt_tokens ?? 0,
        outputTokens: usageRaw.completion_tokens ?? 0,
        cachedInputTokens:
          usageRaw.prompt_tokens_details?.cached_tokens ??
          usageRaw.cache_read_input_tokens ??
          0,
        cacheWriteTokens:
          usageRaw.prompt_tokens_details?.cache_write_tokens ??
          usageRaw.cache_creation_input_tokens ??
          0,
      });
    }
  }

  const result: StreamResult = {
    finishReason,
    truncated: isTruncatedFinishReason(finishReason),
  };
  onFinish?.(result);
  return result;
}

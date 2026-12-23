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
};

/**
 * Explicit `cache_control` blocks are required on OpenRouter for Anthropic Claude
 * and Alibaba Qwen models to activate server-side KV prompt caching.
 * Google Gemini (2.5+/3.x/4.x), OpenAI, DeepSeek, and Grok perform zero-surcharge
 * automatic implicit prefix caching on plain append-only string messages.
 */
function supportsExplicitOpenRouterCache(baseUrl: string | null | undefined, model: string): boolean {
  if (!baseUrl || !baseUrl.includes('openrouter.ai')) return false;
  const lower = model.toLowerCase();
  return lower.startsWith('anthropic/') || lower.startsWith('qwen/');
}

function formatMessageForOpenAI(
  m: ChatMessageItem,
  useExplicitCacheBlocks: boolean
): OpenAI.Chat.Completions.ChatCompletionMessageParam {
  if (useExplicitCacheBlocks && m.parts && m.parts.length > 0 && m.role === 'user') {
    const contentParts: OpenRouterTextPart[] = m.parts.map((p) => ({
      type: 'text',
      text: p.text,
      ...(p.cacheControl ? { cache_control: { type: 'ephemeral' as const } } : {}),
    }));
    return {
      role: 'user',
      content: contentParts as unknown as OpenAI.Chat.Completions.ChatCompletionContentPart[],
    };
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

  const buildParams = (
    enableCacheBlocks: boolean,
    enableReasoning: boolean
  ): OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming & {
    reasoning?: OpenRouterReasoning;
    include_reasoning?: boolean;
  } => {
    const formattedMessages = messages.map((m) =>
      formatMessageForOpenAI(m, enableCacheBlocks)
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
      ...(cacheUserKey ? { user: cacheUserKey } : {}),
      ...(reasoningParam ? { reasoning: reasoningParam } : {}),
      ...(!reasoningParam && enableReasoning && isOpenRouter && reasoningEnabled !== false
        ? { include_reasoning: true }
        : {}),
    };
  };

  const useExplicitCacheBlocks =
    supportsExplicitOpenRouterCache(baseUrl, model) &&
    messages.some((m) => !!(m.parts && m.parts.length > 0 && m.role === 'user'));

  const shouldSendReasoning = Boolean(
    isOpenRouter || reasoningMaxTokens || reasoningEffort || reasoningEnabled !== undefined
  );

  let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
  try {
    stream = await client.chat.completions.create(buildParams(useExplicitCacheBlocks, shouldSendReasoning));
  } catch (err) {
    // Safety fallback: if an upstream provider rejects cache_control or reasoning params with 400,
    // retry seamlessly with plain-string messages so user debates never fail.
    const status = (err as { status?: number })?.status;
    if ((useExplicitCacheBlocks || shouldSendReasoning) && status === 400) {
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

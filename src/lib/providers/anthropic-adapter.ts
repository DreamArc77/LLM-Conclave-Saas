import Anthropic from '@anthropic-ai/sdk';
import { isTruncatedFinishReason } from './truncation';
import type { ChatMessageItem, StreamParams, StreamResult } from './types';

const DEFAULT_MAX_TOKENS = 8192;

export async function streamFromAnthropic({
  apiKey,
  baseUrl,
  model,
  system,
  messages,
  writeSSE,
  onUsage,
  maxTokens,
  onFinish,
}: StreamParams): Promise<StreamResult> {
  const client = new Anthropic({
    apiKey,
    ...(baseUrl ? { baseURL: baseUrl } : {}),
  });

  const anthropicMessages = normalizeForAnthropic(messages);

  const stream = client.messages.stream({
    model,
    max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS,
    messages: anthropicMessages,
    ...(system ? { system } : {}),
  });

  stream.on('streamEvent', async (event) => {
    if (
      event.type === 'content_block_delta' &&
      event.delta.type === 'thinking_delta' &&
      event.delta.thinking
    ) {
      await writeSSE({ type: 'thinking', content: event.delta.thinking });
    }
  });

  stream.on('text', async (text) => {
    await writeSSE({ type: 'chunk', content: text });
  });

  const finalMsg = await stream.finalMessage();
  if (onUsage && finalMsg.usage) {
    const usageRaw = finalMsg.usage as unknown as {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    onUsage({
      inputTokens: usageRaw.input_tokens ?? 0,
      outputTokens: usageRaw.output_tokens ?? 0,
      cachedInputTokens: usageRaw.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usageRaw.cache_creation_input_tokens ?? 0,
    });
  }

  const finishReason = finalMsg.stop_reason ?? undefined;
  const result: StreamResult = {
    finishReason,
    truncated: isTruncatedFinishReason(finishReason),
  };
  onFinish?.(result);
  return result;
}

function toAnthropicBlocks(msg: ChatMessageItem): Anthropic.TextBlockParam[] {
  if (msg.parts && msg.parts.length > 0) {
    return msg.parts.map((p) => ({
      type: 'text' as const,
      text: p.text,
      ...(p.cacheControl ? { cache_control: { type: 'ephemeral' as const } } : {}),
    }));
  }
  return [{ type: 'text' as const, text: msg.content }];
}

function normalizeForAnthropic(messages: ChatMessageItem[]): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = [];

  for (const msg of messages) {
    const hasParts = !!(msg.parts && msg.parts.length > 0);
    const last = result[result.length - 1];
    if (last && last.role === msg.role) {
      if (Array.isArray(last.content) || hasParts) {
        const existingBlocks: Anthropic.TextBlockParam[] = Array.isArray(last.content)
          ? (last.content as Anthropic.TextBlockParam[])
          : [{ type: 'text' as const, text: last.content as string }];
        last.content = [...existingBlocks, ...toAnthropicBlocks(msg)];
      } else {
        last.content = (last.content as string) + '\n\n---\n\n' + msg.content;
      }
    } else {
      result.push({
        role: msg.role,
        content: hasParts ? toAnthropicBlocks(msg) : msg.content,
      });
    }
  }

  return result;
}

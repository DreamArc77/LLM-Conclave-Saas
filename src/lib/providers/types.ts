export interface ContentPart {
  text: string;
  /** Place an ephemeral prompt cache breakpoint after this text block when supported. */
  cacheControl?: boolean;
}

export interface ChatMessageItem {
  role: 'user' | 'assistant';
  content: string;
  displayName?: string;
  /** Optional structured text blocks for explicit provider-side prompt caching. */
  parts?: ContentPart[];
}

export interface UsageData {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
}

export interface StreamResult {
  finishReason?: string;
  /** True when the provider stopped because the output token cap was reached. */
  truncated: boolean;
}

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface StreamParams {
  apiKey: string;
  baseUrl?: string | null;
  model: string;
  system?: string;
  messages: Array<ChatMessageItem>;
  writeSSE: (data: { type: string; content?: string; message?: string }) => Promise<void>;
  onUsage?: (usage: UsageData) => void;
  /** Hard completion-token cap for this call. */
  maxTokens?: number;
  /** OpenRouter reasoning-token cap (mutually exclusive with reasoningEffort). */
  reasoningMaxTokens?: number;
  /** OpenRouter unified reasoning effort level (e.g. 'low', 'minimal'). */
  reasoningEffort?: ReasoningEffort;
  /** Explicitly toggle OpenRouter reasoning (set false on utility tasks like compaction). */
  reasoningEnabled?: boolean;
  /** Stable session/user key passed to OpenRouter `user` field for sticky prompt-cache routing. */
  cacheUserKey?: string;
  /** Called once the stream ends, with the normalized stop reason. */
  onFinish?: (result: StreamResult) => void;
}

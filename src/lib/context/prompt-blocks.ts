import { getUserRoleLabel } from '@/i18n/prompts';
import {
  estimateTokens,
  trimContextForBudget,
  type ContextMessage,
} from './tokens';
import type { ChatMessageItem, ContentPart } from '@/lib/providers/types';
import type { Locale } from '@/i18n';

/** Minimum cumulative token length before placing an explicit cache_control breakpoint. */
const MIN_CACHEABLE_PREFIX_TOKENS = 1024;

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
  /** Display name of the model about to speak — aligns explicit cache breakpoints to its previous turn. */
  currentModelName?: string;
  /** Model's input token budget (undefined for uncapped BYOK). */
  inputBudget?: number;
  /** Estimated token count of the static system prompt. */
  systemPromptTokens?: number;
  /**
   * Enable explicit `cacheControl` breakpoints for providers that require or
   * benefit from them (Anthropic Claude, Alibaba Qwen, OpenAI GPT-5.6+/6+).
   */
  enableCacheControl: boolean;
  /**
   * Whether to place a trailing cache breakpoint at the end of this prompt to
   * warm the cache for a subsequent round or follow-up turn. Set false on the
   * final round of a first-turn debate to avoid paying 1.25x cache-write
   * surcharges on unread tail tokens while still hitting Breakpoint #1.
   */
  warmTrailingCache?: boolean;
}

export interface BuildDebateMessagesResult {
  messages: ChatMessageItem[];
  trimmed: boolean;
  originalTokens: number;
  finalTokens: number;
}

/**
 * Formats a single conversation turn using a canonical speaker label (`User` or `displayName`)
 * without per-speaker rewriting so the transcript is strictly append-only and byte-identical
 * across rounds AND follow-up user turns.
 */
export function formatCanonicalTurn(locale: Locale, msg: ContextMessage): string {
  const userLabel = getUserRoleLabel(locale);
  const label = msg.role === 'user' ? userLabel : (msg.displayName || 'AI');
  return `${label}:\n${msg.content}`;
}

/**
 * Formats a sequence of messages using canonical speaker labels separated by `\n\n`.
 */
export function formatCanonicalTranscript(
  locale: Locale,
  messages: ContextMessage[]
): string {
  return messages.map((m) => formatCanonicalTurn(locale, m)).join('\n\n');
}

/**
 * Finds the index of the most recent assistant message spoken by `currentModelName`
 * in the strictly append-only transcript. Splitting right before this index isolates
 * the exact byte prefix this model previously processed, enabling byte-exact explicit
 * `cache_control` hits (Anthropic / Qwen) across both Round N+1 and Follow-up Turn N+1.
 */
function findLastOwnTurnIndex(
  entries: ContextMessage[],
  currentModelName: string | undefined
): number {
  if (!currentModelName) return -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.role === 'assistant' && entry.displayName === currentModelName) {
      return i;
    }
  }
  return -1;
}

/**
 * Construct strictly append-only, prompt-cache-optimal debate messages:
 *
 * Every user turn and model reply is serialized in one unchanging canonical sequence:
 *   `[...priorContext, { role: 'user', content: query }, ...completedRounds, ...currentRoundTurns]`
 *
 * Why this achieves industry-standard 60%–90% prompt cache efficiency:
 * 1. **Zero prefix mutation across turns & rounds**: Turn 1's transcript is a byte-exact
 *    prefix of Turn 2's transcript (and Round 1 is a byte-exact prefix of Round 2).
 *    Implicit-caching providers (OpenAI, Google Gemini, DeepSeek, Grok) automatically
 *    hit their KV cache on every follow-up turn and subsequent round with zero write surcharge.
 * 2. **Aligned explicit breakpoints for Anthropic & Qwen**: When `enableCacheControl` is true,
 *    we place breakpoint #1 right before `currentModelName`'s previous reply (exact byte match
 *    to the previous call's cached prefix -> 90% read discount) and breakpoint #2 at the end
 *    of the current prompt (warming the cache for the next round or follow-up turn).
 * 3. **Zero duplicate query billing**: `query` appears exactly once (not duplicated in system).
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
    currentModelName,
    inputBudget,
    systemPromptTokens = 0,
    enableCacheControl,
    warmTrailingCache = true,
  } = params;

  const allEntries: ContextMessage[] = [
    ...priorContext,
    { role: 'user', content: query },
    ...completedRounds.flatMap((r) => r.turns),
    ...currentRoundTurns,
  ];

  const fullText = formatCanonicalTranscript(locale, allEntries);
  const fullTokens = estimateTokens(fullText) + 12;

  // Enforce hard per-model input budget without duplicating `query`.
  if (inputBudget && fullTokens + systemPromptTokens > inputBudget) {
    const trimmed = trimContextForBudget(allEntries, inputBudget, {
      systemPromptTokens: systemPromptTokens + 80,
      locale,
    });
    const trimmedText = formatCanonicalTranscript(locale, trimmed.messages);
    const trimmedTokens = estimateTokens(trimmedText) + 12;
    const markTrimmed =
      enableCacheControl &&
      warmTrailingCache &&
      trimmedTokens + systemPromptTokens >= MIN_CACHEABLE_PREFIX_TOKENS;

    return {
      messages: [
        {
          role: 'user',
          content: trimmedText,
          ...(markTrimmed ? { parts: [{ text: trimmedText, cacheControl: true }] } : {}),
        },
      ],
      trimmed: true,
      originalTokens: fullTokens,
      finalTokens: trimmedTokens,
    };
  }

  // Build explicit cache_control parts only when enabled and cumulative tokens clear the floor.
  let parts: ContentPart[] | undefined;
  if (enableCacheControl && fullTokens + systemPromptTokens >= MIN_CACHEABLE_PREFIX_TOKENS) {
    const splitIdx = findLastOwnTurnIndex(allEntries, currentModelName);

    if (splitIdx > 0) {
      const prevPrefixText = formatCanonicalTranscript(locale, allEntries.slice(0, splitIdx));
      const deltaText = `\n\n${formatCanonicalTranscript(locale, allEntries.slice(splitIdx))}`;
      const prevPrefixTokens = estimateTokens(prevPrefixText) + 12 + systemPromptTokens;
      const markPrev = prevPrefixTokens >= MIN_CACHEABLE_PREFIX_TOKENS;
      const markDelta = warmTrailingCache;

      if (markPrev || markDelta) {
        parts = [
          {
            text: prevPrefixText,
            ...(markPrev ? { cacheControl: true } : {}),
          },
          {
            text: deltaText,
            ...(markDelta ? { cacheControl: true } : {}),
          },
        ];
      }
    } else if (warmTrailingCache) {
      parts = [{ text: fullText, cacheControl: true }];
    }
  }

  return {
    messages: [
      {
        role: 'user',
        content: fullText,
        ...(parts ? { parts } : {}),
      },
    ],
    trimmed: false,
    originalTokens: fullTokens,
    finalTokens: fullTokens,
  };
}

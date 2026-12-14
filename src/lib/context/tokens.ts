import type { Locale } from '@/i18n';

export interface ContextMessage {
  role: 'user' | 'assistant';
  content: string;
  displayName?: string;
  id?: string;
  timestamp?: number;
}

export const COMPACTION_SUMMARY_LABEL = '[Prior Summary]';

// CJK ideographs, Kana, Hangul, and fullwidth punctuation typically tokenize at
// ~1.1–1.5 tokens per character across Claude / GPT / Gemini tokenizers.
const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u3040-\u30FF\uAC00-\uD7AF]/g;

/**
 * Lightweight, dependency-free token estimator calibrated for mixed CJK/English text.
 * Deliberately slightly conservative on CJK (1.3 tok/char) to avoid under-estimating
 * prompt budgets on Claude/GPT tokenizers.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 1.3 + otherCount * 0.28);
}

/** Estimate prompt tokens for an array of messages including per-turn framing overhead. */
export function estimateMessagesTokens(
  messages: Array<{ content: string; displayName?: string }>
): number {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(m.content) + 12;
  }
  return total;
}

function omissionMarker(locale?: Locale): string {
  switch (locale) {
    case 'en':
      return '\n\n[... middle section omitted to stay within context budget ...]\n\n';
    case 'ja':
      return '\n\n[... コンテキスト上限に収めるため中略しました ...]\n\n';
    default:
      return '\n\n[... 为控制上下文长度，中间过长内容已省略 ...]\n\n';
  }
}

/**
 * Truncate a single oversized message by preserving its beginning (~70%) and end (~25%).
 * Returns the original string untouched if it fits within `maxTokens`.
 */
export function truncateOversizedText(
  text: string,
  maxTokens: number,
  locale?: Locale
): string {
  if (!text || maxTokens <= 0) return text;
  const estimated = estimateTokens(text);
  if (estimated <= maxTokens) return text;

  const marker = omissionMarker(locale);
  const markerTokens = estimateTokens(marker);
  const usableTokens = Math.max(64, maxTokens - markerTokens);

  // Convert token ratio to approximate character budget, then refine safely
  const ratio = usableTokens / estimated;
  const approxChars = Math.max(120, Math.floor(text.length * ratio * 0.95));
  const headChars = Math.max(80, Math.floor(approxChars * 0.72));
  const tailChars = Math.max(40, approxChars - headChars);

  if (headChars + tailChars >= text.length) return text;
  return `${text.slice(0, headChars).trimEnd()}${marker}${text.slice(text.length - tailChars).trimStart()}`;
}

export interface TrimBudgetOptions {
  systemPromptTokens?: number;
  reserveTokens?: number;
  locale?: Locale;
}

export interface TrimBudgetResult<T extends ContextMessage> {
  messages: T[];
  trimmed: boolean;
  originalTokens: number;
  finalTokens: number;
}

/**
 * Trim conversation context to stay within a model's input token budget.
 * Priority order:
 *   1. Leading rolling summary (`[Prior Summary]`), if present
 *   2. Latest user message (current query — never dropped)
 *   3. Latest overall message (e.g. previous speaker in an active debate)
 *   4. Initial user proposition (trimmed if huge)
 *   5. Most recent intermediate turns, walking backwards until budget is full
 */
export function trimContextForBudget<T extends ContextMessage>(
  context: T[],
  budgetTokens?: number,
  options: TrimBudgetOptions = {}
): TrimBudgetResult<T> {
  const originalTokens = estimateMessagesTokens(context);
  if (!budgetTokens || budgetTokens <= 0 || context.length === 0) {
    return { messages: context, trimmed: false, originalTokens, finalTokens: originalTokens };
  }

  const overhead = (options.systemPromptTokens ?? 0) + (options.reserveTokens ?? 0);
  const availableBudget = Math.max(1024, budgetTokens - overhead);

  if (originalTokens <= availableBudget) {
    return { messages: context, trimmed: false, originalTokens, finalTokens: originalTokens };
  }

  const normalized: T[] = context.map((m) => ({ ...m }));
  const keep = new Set<number>();

  const hasSummaryAtZero =
    normalized[0]?.displayName === COMPACTION_SUMMARY_LABEL;

  // Find latest user message (skipping leading summary marker)
  let lastUserIdx = -1;
  for (let i = normalized.length - 1; i >= 0; i--) {
    if (i === 0 && hasSummaryAtZero) continue;
    if (normalized[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  // Find first real user proposition
  let firstUserIdx = -1;
  for (let i = hasSummaryAtZero ? 1 : 0; i < normalized.length; i++) {
    if (normalized[i].role === 'user') {
      firstUserIdx = i;
      break;
    }
  }

  const lastIdx = normalized.length - 1;

  // Helper to cap an anchor message so one massive message cannot crowd out everything
  const capMessage = (idx: number, capTokens: number) => {
    const msg = normalized[idx];
    if (!msg) return;
    const t = estimateTokens(msg.content);
    if (t > capTokens) {
      normalized[idx] = {
        ...msg,
        content: truncateOversizedText(msg.content, capTokens, options.locale),
      };
    }
  };

  if (hasSummaryAtZero) {
    capMessage(0, Math.floor(availableBudget * 0.25));
    keep.add(0);
  }

  if (lastUserIdx >= 0) {
    capMessage(lastUserIdx, Math.floor(availableBudget * 0.4));
    keep.add(lastUserIdx);
  }

  if (lastIdx >= 0 && !keep.has(lastIdx)) {
    capMessage(lastIdx, Math.floor(availableBudget * 0.35));
    keep.add(lastIdx);
  }

  let used = 0;
  for (const idx of keep) {
    used += estimateTokens(normalized[idx].content) + 12;
  }

  // Keep the initial user proposition if distinct and space permits
  if (firstUserIdx >= 0 && !keep.has(firstUserIdx)) {
    const initialCap = Math.min(1500, Math.floor(availableBudget * 0.15));
    capMessage(firstUserIdx, initialCap);
    const firstTokens = estimateTokens(normalized[firstUserIdx].content) + 12;
    if (used + firstTokens <= availableBudget) {
      keep.add(firstUserIdx);
      used += firstTokens;
    }
  }

  // Fill remaining budget from most recent to oldest
  for (let i = normalized.length - 1; i >= 0; i--) {
    if (keep.has(i)) continue;
    const msgTokens = estimateTokens(normalized[i].content) + 12;
    if (used + msgTokens > availableBudget) {
      // Stop walking backwards once the newest skipped message doesn't fit,
      // preserving contiguous recent conversation order.
      break;
    }
    keep.add(i);
    used += msgTokens;
  }

  const trimmedMessages = [...keep]
    .sort((a, b) => a - b)
    .map((idx) => normalized[idx]);

  return {
    messages: trimmedMessages,
    trimmed: true,
    originalTokens,
    finalTokens: estimateMessagesTokens(trimmedMessages),
  };
}

export interface CompactionSplit<T extends ContextMessage> {
  toCompact: T[];
  toKeep: T[];
  throughTimestamp: number;
  throughId?: string;
}

export interface SplitCompactionOptions {
  /** Minimum verbatim messages kept when the latest single turn is itself huge. */
  minKeepMessages?: number;
  /** Maximum token size of the verbatim hot window before trimming older replies within it. */
  maxKeepTokens?: number;
  /** Minimum number of messages worth compacting in one run. */
  minCompactMessages?: number;
}

/**
 * Partition uncompacted conversation messages into a strictly disjoint prefix (`toCompact`)
 * and suffix (`toKeep`).
 *
 * Strategy:
 * - Default: keep the entire latest user turn (last `role === 'user'` message and all
 *   model replies after it) 100% verbatim; compact all strictly earlier turns.
 * - Fallback for giant single turns (e.g. many models × many rounds exceeding `maxKeepTokens`):
 *   keep the newest messages up to `maxKeepTokens` (at least `minKeepMessages`) and compact
 *   the older prefix so the active context still shrinks reliably.
 */
export function splitForRollingCompaction<T extends ContextMessage>(
  uncompactedMessages: T[],
  options: SplitCompactionOptions = {}
): CompactionSplit<T> | null {
  const minKeepMessages = options.minKeepMessages ?? 4;
  const maxKeepTokens = options.maxKeepTokens ?? 8000;
  const minCompactMessages = options.minCompactMessages ?? 2;

  if (uncompactedMessages.length < minCompactMessages + 1) {
    return null;
  }

  // Locate the start of the latest user turn
  let lastUserIdx = -1;
  for (let i = uncompactedMessages.length - 1; i >= 0; i--) {
    if (uncompactedMessages[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  let splitIdx = lastUserIdx > 0 ? lastUserIdx : 0;

  // Check if the latest turn itself is oversized (or if we only have Turn 1)
  const candidateKeep = uncompactedMessages.slice(splitIdx);
  const candidateKeepTokens = estimateMessagesTokens(candidateKeep);

  if (splitIdx < minCompactMessages || candidateKeepTokens > maxKeepTokens) {
    // Walk backwards from the end to find the largest suffix within maxKeepTokens
    // while keeping at least minKeepMessages (if enough messages exist).
    let keptTokens = 0;
    let keptCount = 0;
    let fallbackSplitIdx = uncompactedMessages.length;

    for (let i = uncompactedMessages.length - 1; i >= 0; i--) {
      const msgTokens = estimateTokens(uncompactedMessages[i].content) + 12;
      if (keptCount >= minKeepMessages && keptTokens + msgTokens > maxKeepTokens) {
        break;
      }
      keptTokens += msgTokens;
      keptCount++;
      fallbackSplitIdx = i;
    }

    // Prefer keeping the whole latest turn when it fits and gives enough messages to compact;
    // otherwise use the token-bounded suffix split.
    if (splitIdx >= minCompactMessages && candidateKeepTokens <= maxKeepTokens) {
      // keep splitIdx = lastUserIdx
    } else {
      splitIdx = fallbackSplitIdx;
    }
  }

  if (splitIdx < minCompactMessages || splitIdx >= uncompactedMessages.length) {
    return null;
  }

  const toCompact = uncompactedMessages.slice(0, splitIdx);
  const toKeep = uncompactedMessages.slice(splitIdx);
  const lastCompacted = toCompact[toCompact.length - 1];

  return {
    toCompact,
    toKeep,
    throughTimestamp: lastCompacted.timestamp ?? Date.now(),
    throughId: lastCompacted.id,
  };
}

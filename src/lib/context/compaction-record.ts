import type { ChatMessage } from '@/types/chat';
import { COMPACTION_SUMMARY_LABEL } from './tokens';

/**
 * Persisted compaction state stored as a single deterministic system record per session
 * inside `chat_messages` (Supabase) and `db.messages` (IndexedDB).
 *
 * Zero-migration layout:
 * - `id`: `${sessionId}__compaction`
 * - `isSystem`: true
 * - `displayName`: `'__compaction__'`
 * - `modelId`: `${untilTimestamp}:${throughId}` (or `${untilTimestamp}`)
 * - `content`: latest rolling summary text
 * - `timestamp`: 0 (always sorts stably before normal messages)
 */
export const COMPACTION_RECORD_MARKER = '__compaction__';

export interface CompactionState {
  summary: string | null;
  untilTimestamp: number | null;
  throughId: string | null;
}

export function compactionRecordId(sessionId: string): string {
  return `${sessionId}__compaction`;
}

export function isCompactionRecord(message: Pick<ChatMessage, 'id' | 'isSystem' | 'displayName'>): boolean {
  return (
    !!message.isSystem &&
    (message.displayName === COMPACTION_RECORD_MARKER || message.id.endsWith('__compaction'))
  );
}

export function encodeCompactionWatermark(untilTimestamp: number, throughId?: string | null): string {
  return throughId ? `${untilTimestamp}:${throughId}` : `${untilTimestamp}`;
}

export function decodeCompactionWatermark(raw?: string | null): {
  untilTimestamp: number | null;
  throughId: string | null;
} {
  if (!raw) return { untilTimestamp: null, throughId: null };
  const sepIdx = raw.indexOf(':');
  if (sepIdx === -1) {
    const ts = Number(raw);
    return { untilTimestamp: Number.isFinite(ts) ? ts : null, throughId: null };
  }
  const ts = Number(raw.slice(0, sepIdx));
  const id = raw.slice(sepIdx + 1) || null;
  return { untilTimestamp: Number.isFinite(ts) ? ts : null, throughId: id };
}

export function createCompactionRecord(
  sessionId: string,
  summary: string,
  untilTimestamp: number,
  throughId?: string | null
): ChatMessage {
  return {
    id: compactionRecordId(sessionId),
    sessionId,
    role: 'assistant',
    content: summary,
    displayName: COMPACTION_RECORD_MARKER,
    modelId: encodeCompactionWatermark(untilTimestamp, throughId),
    timestamp: 0,
    isSystem: true,
  };
}

/**
 * Separate persisted compaction metadata from user-visible messages.
 * Always resets compaction state cleanly when a session has no record.
 */
export function extractCompactionState(messages: ChatMessage[]): {
  compaction: CompactionState;
  visibleMessages: ChatMessage[];
} {
  let summary: string | null = null;
  let untilTimestamp: number | null = null;
  let throughId: string | null = null;
  const visibleMessages: ChatMessage[] = [];

  for (const m of messages) {
    if (isCompactionRecord(m)) {
      if (m.content?.trim()) {
        summary = m.content;
        const meta = decodeCompactionWatermark(m.modelId);
        untilTimestamp = meta.untilTimestamp;
        throughId = meta.throughId;
      }
      continue;
    }
    visibleMessages.push(m);
  }

  return {
    compaction: { summary, untilTimestamp, throughId },
    visibleMessages,
  };
}

/**
 * Return chronological conversation messages (excluding system/error/voteCard/compaction records)
 * that come strictly AFTER the compaction watermark.
 */
export function getUncompactedMessages(
  messages: ChatMessage[],
  sessionId: string | null,
  compaction: CompactionState,
  excludeMessageId?: string
): ChatMessage[] {
  const conv = messages.filter(
    (m) =>
      (!sessionId || m.sessionId === sessionId) &&
      m.id !== excludeMessageId &&
      !m.isSystem &&
      !m.isError &&
      !m.voteCard &&
      !isCompactionRecord(m)
  );

  if (!compaction.summary) {
    return conv;
  }

  if (compaction.throughId) {
    const cutIdx = conv.findIndex((m) => m.id === compaction.throughId);
    if (cutIdx !== -1) {
      return conv.slice(cutIdx + 1);
    }
  }

  if (compaction.untilTimestamp !== null) {
    return conv.filter((m) => m.timestamp > compaction.untilTimestamp!);
  }

  return conv;
}

/**
 * Build the effective LLM context array (optional leading `[Prior Summary]` +
 * uncompacted recent messages) for relay, voting, and report generation.
 */
export function buildEffectiveContext(
  messages: ChatMessage[],
  sessionId: string | null,
  compaction: CompactionState,
  excludeMessageId?: string
): Array<{ role: 'user' | 'assistant'; content: string; displayName?: string; id?: string; timestamp?: number }> {
  const recent = getUncompactedMessages(messages, sessionId, compaction, excludeMessageId);
  const mapped = recent.map((m) => ({
    role: m.role,
    content: m.content,
    displayName: m.displayName,
    id: m.id,
    timestamp: m.timestamp,
  }));

  if (compaction.summary) {
    return [
      { role: 'user', content: compaction.summary, displayName: COMPACTION_SUMMARY_LABEL },
      ...mapped,
    ];
  }

  return mapped;
}

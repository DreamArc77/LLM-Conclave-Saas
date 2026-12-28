import { nanoid } from 'nanoid';
import { useConfigStore } from '@/stores/config-store';
import { useChatStore } from '@/stores/chat-store';
import { useLocaleStore } from '@/stores/locale-store';
import { useUIStore } from '@/stores/ui-store';
import { getMessages, interpolate } from '@/i18n';
import { addMessage, createSession, getSessionMessages } from '@/lib/db/operations';
import { parseRelayStream } from './stream-parser';
import type { RelaySSEEvent } from './stream-parser';
import type { ChatMessage } from '@/types/chat';
import type { ProviderId } from '@/types/config';
import {
  COMPACT_TRIGGER_TOKENS,
  COMPACT_MAX_KEEP_TOKENS,
  COMPACT_MIN_KEEP_MESSAGES,
} from '@/config/credit-packages';
import {
  buildEffectiveContext,
  createCompactionRecord,
  extractCompactionState,
  getUncompactedMessages,
} from '@/lib/context/compaction-record';
import {
  estimateMessagesTokens,
  estimateTokens,
  splitForRollingCompaction,
} from '@/lib/context/tokens';

const ACTIVE_RELAY_KEY = 'activeRelay';
const compactingSessions = new Set<string>();

// ---------------------------------------------------------------------------
// Background rolling compaction — triggered after relay when active context
// crosses COMPACT_TRIGGER_TOKENS (8,000 tokens). Keeps the latest complete
// user turn verbatim and merges strictly earlier turns into a persisted summary.
// ---------------------------------------------------------------------------

async function triggerBackgroundCompaction(sessionId: string): Promise<void> {
  if (compactingSessions.has(sessionId)) return;

  const state = useChatStore.getState();
  if (state.activeSessionId !== sessionId) return;

  const compaction = {
    summary: state.compactedSummary,
    untilTimestamp: state.compactedUntilTimestamp,
    throughId: state.compactedThroughId,
  };

  const uncompacted = getUncompactedMessages(state.messages, sessionId, compaction);
  if (uncompacted.length < 3) return;

  const activeTokens =
    (compaction.summary ? estimateTokens(compaction.summary) + 12 : 0) +
    estimateMessagesTokens(uncompacted);

  if (activeTokens < COMPACT_TRIGGER_TOKENS) return;

  const split = splitForRollingCompaction(uncompacted, {
    minKeepMessages: COMPACT_MIN_KEEP_MESSAGES,
    maxKeepTokens: COMPACT_MAX_KEEP_TOKENS,
    minCompactMessages: 2,
  });
  if (!split) return;

  // Skip tiny prefixes when there is no prior summary yet
  if (!compaction.summary && estimateMessagesTokens(split.toCompact) < 1500) return;

  compactingSessions.add(sessionId);
  try {
    const locale = useLocaleStore.getState().locale;
    // Provide a BYOK fallback model for self-hosted OSS mode (ignored by server for presets)
    const byokModel = useConfigStore
      .getState()
      .getEnabledModels()
      .find((m) => !m.isPreset && !!m.apiKey);

    const res = await fetch('/api/compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        existingSummary: compaction.summary,
        messages: split.toCompact.map((m) => ({
          role: m.role,
          content: m.content,
          displayName: m.displayName,
        })),
        locale,
        ...(byokModel
          ? {
              fallbackModel: {
                id: byokModel.id,
                modelId: byokModel.modelId,
                providerId: byokModel.providerId,
                displayName: byokModel.displayName || byokModel.modelId,
                apiKey: byokModel.apiKey,
                isPreset: false,
                baseUrl: byokModel.baseUrl || undefined,
              },
            }
          : {}),
      }),
    });

    if (!res.ok) return;
    const { summary } = (await res.json()) as { summary?: string };
    if (!summary?.trim()) return;

    // Persist to IndexedDB + Supabase so compaction survives reloads & session switches
    const record = createCompactionRecord(
      sessionId,
      summary.trim(),
      split.throughTimestamp,
      split.throughId ?? null
    );
    await addMessage(record);

    // Only update in-memory Zustand store if user is still viewing this exact session
    if (useChatStore.getState().activeSessionId === sessionId) {
      useChatStore
        .getState()
        .setCompactionState(summary.trim(), split.throughTimestamp, split.throughId ?? null);
    }
    console.log(
      `[Relay] Context compacted for session ${sessionId}: archived=${split.toCompact.length} kept=${split.toKeep.length}`
    );
  } finally {
    compactingSessions.delete(sessionId);
  }
}

// ---------------------------------------------------------------------------
// Event handler factory — shared logic for executeRelay and reconnectRelay
// ---------------------------------------------------------------------------

function createEventProcessor(sessionId: string, existingIds: Set<string>, relayRunId: string) {
  let streamingBuffer = '';
  let thinkingBuffer = '';
  let summaryBuffer = '';
  let summaryMode = false;
  let relayHasEnded = false;
  let hasPendingContent = false;
  let hasPendingThinking = false;
  let flushRaf: number | null = null;
  let flushTimeout: ReturnType<typeof setTimeout> | null = null;

  function performFlush() {
    flushRaf = null;
    flushTimeout = null;
    const store = useChatStore.getState();
    if (hasPendingThinking) {
      store.updateStreamingThinking(thinkingBuffer);
      hasPendingThinking = false;
    }
    if (hasPendingContent) {
      store.updateStreamingContent(streamingBuffer);
      hasPendingContent = false;
    }
  }

  function scheduleFlush() {
    if (flushRaf !== null || flushTimeout !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      flushRaf = requestAnimationFrame(performFlush);
    } else {
      flushTimeout = setTimeout(performFlush, 16);
    }
  }

  function flushImmediately() {
    if (flushRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(flushRaf);
      flushRaf = null;
    }
    if (flushTimeout !== null) {
      clearTimeout(flushTimeout);
      flushTimeout = null;
    }
    performFlush();
  }

  const handleEvent = async (event: RelaySSEEvent): Promise<void> => {
    switch (event.type) {
      case 'model_start':
        flushImmediately();
        streamingBuffer = '';
        thinkingBuffer = '';
        useChatStore.getState().setRelayRound(event.round);
        useChatStore.getState().advanceRelay(event.modelIndex, event.displayName);
        break;

      case 'summary_start':
        summaryMode = true;
        summaryBuffer = '';
        break;

      case 'thinking':
        if (!summaryMode && event.text) {
          thinkingBuffer += event.text;
          hasPendingThinking = true;
          scheduleFlush();
        }
        break;

      case 'content':
        if (summaryMode) {
          summaryBuffer += event.text;
        } else {
          streamingBuffer += event.text;
          hasPendingContent = true;
          scheduleFlush();
        }
        break;

      case 'model_done': {
        flushImmediately();
        const finalThinking = (event.thinking ?? thinkingBuffer).trim() || undefined;
        useChatStore.getState().updateStreamingContent('');
        useChatStore.getState().updateStreamingThinking('');
        streamingBuffer = '';
        thinkingBuffer = '';
        if (event.content.length > 0) {
          // Deterministic ID — stable across reconnects for the same relay run,
          // unique across different relay runs on the same session (relayRunId)
          const msgId = `${sessionId}-${relayRunId}-r${event.round}-m${event.modelIndex}`;
          const assistantMsg: ChatMessage = {
            id: msgId,
            sessionId,
            role: 'assistant',
            content: event.content,
            ...(finalThinking ? { thinking: finalThinking } : {}),
            modelId: event.modelId,
            providerId: event.providerId as ProviderId,
            displayName: event.displayName,
            timestamp: Date.now(),
          };
          if (!existingIds.has(msgId)) {
            existingIds.add(msgId);
            useChatStore.getState().appendMessage(assistantMsg);
          }
          await addMessage(assistantMsg); // put() — idempotent upsert
        }
        break;
      }

      case 'model_error': {
        flushImmediately();
        useChatStore.getState().updateStreamingContent('');
        useChatStore.getState().updateStreamingThinking('');
        streamingBuffer = '';
        thinkingBuffer = '';
        const errId = `${sessionId}-${relayRunId}-r${event.round}-m${event.modelIndex}-err`;
        const locale = useLocaleStore.getState().locale;
        const softMsg = getMessages(locale).chat.modelBusyError;
        const errorMsg: ChatMessage = {
          id: errId,
          sessionId,
          role: 'assistant',
          content: '',
          modelId: event.modelId,
          providerId: event.providerId as ProviderId,
          displayName: event.displayName,
          timestamp: Date.now(),
          isError: true,
          errorMessage: softMsg,
        };
        if (!existingIds.has(errId)) {
          existingIds.add(errId);
          useChatStore.getState().appendMessage(errorMsg);
        }
        await addMessage(errorMsg);
        break;
      }

      case 'summary_done': {
        summaryMode = false;
        const markdown = summaryBuffer.length > 0 ? summaryBuffer : (event.markdown ?? '');
        const summaryId = `${sessionId}-${relayRunId}-summary`;
        const locale = useLocaleStore.getState().locale;
        const relayMsgs = getMessages(locale);
        const systemMsg: ChatMessage = {
          id: summaryId,
          sessionId,
          role: 'assistant',
          content: interpolate(relayMsgs.relay.complete, { seconds: event.elapsedSec, topic: event.topic }),
          timestamp: Date.now(),
          isSystem: true,
          reportMarkdown: markdown,
          reportFilename: event.filename,
          reportLocale: locale,
          usageStats: event.usageStats,
        };
        if (!existingIds.has(summaryId)) {
          existingIds.add(summaryId);
          useChatStore.getState().appendMessage(systemMsg);
        }
        await addMessage(systemMsg); // put() — idempotent upsert
        break;
      }

      case 'compaction_applied': {
        if (event.summary?.trim()) {
          const throughTs = event.throughTimestamp ?? Date.now();
          const throughId = event.throughId ?? null;
          const record = createCompactionRecord(sessionId, event.summary.trim(), throughTs, throughId);
          await addMessage(record);
          if (useChatStore.getState().activeSessionId === sessionId) {
            useChatStore.getState().setCompactionState(event.summary.trim(), throughTs, throughId);
          }
        }
        break;
      }

      case 'relay_done': {
        relayHasEnded = true;
        localStorage.removeItem(ACTIVE_RELAY_KEY);
        useChatStore.getState().completeRelay();
        window.dispatchEvent(new CustomEvent('credits-changed'));
        // Check active uncompacted context against COMPACT_TRIGGER_TOKENS (8,000)
        // and silently pre-compact in the background for zero-latency follow-ups.
        triggerBackgroundCompaction(sessionId).catch(() => {});
        // Append "conclude discussion" prompt so the user can start the voting/decision phase
        const concludeId = `${sessionId}-${relayRunId}-conclude`;
        if (!existingIds.has(concludeId)) {
          existingIds.add(concludeId);
          const concludeMsg: ChatMessage = {
            id: concludeId,
            sessionId,
            role: 'assistant',
            content: '',
            timestamp: Date.now(),
            isSystem: true,
            isConcludePrompt: true,
          };
          useChatStore.getState().appendMessage(concludeMsg);
          // Note: conclude prompt is ephemeral — not persisted to IndexedDB
        }
        break;
      }

      case 'error': {
        flushImmediately();
        relayHasEnded = true;
        localStorage.removeItem(ACTIVE_RELAY_KEY);
        console.error('[Relay] Server error event:', event.message);
        const locale = useLocaleStore.getState().locale;
        const softMsg = getMessages(locale).chat.modelBusyError;
        const activeRelay = useChatStore.getState().relay;
        const errId = `${sessionId}-${relayRunId}-err`;
        if (!existingIds.has(errId)) {
          existingIds.add(errId);
          const errorMsg: ChatMessage = {
            id: errId,
            sessionId,
            role: 'assistant',
            content: '',
            displayName: activeRelay.currentModelName || undefined,
            timestamp: Date.now(),
            isError: true,
            errorMessage: softMsg,
          };
          useChatStore.getState().appendMessage(errorMsg);
        }
        useChatStore.getState().errorRelay(event.message);
        break;
      }

      case 'keepalive':
      case 'done':
        break;
    }
  };

  return {
    handleEvent,
    isEnded: () => relayHasEnded,
  };
}

// ---------------------------------------------------------------------------
// connectAndProcess — connects to the events endpoint and processes the stream
// ---------------------------------------------------------------------------

async function connectAndProcess(
  sessionId: string,
  handleEvent: (event: RelaySSEEvent) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const url = `/api/relay/events?sessionId=${encodeURIComponent(sessionId)}&from=0`;

  // Retry up to 4 attempts with exponential backoff (1s, 2s, 4s).
  // iOS Safari returns "Load failed" when the network is briefly unavailable
  // right after the user unlocks the screen — we must not give up on the first try.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (signal?.aborted) return;

    if (attempt > 0) {
      const delay = 1000 * Math.pow(2, attempt - 1); // 1s, 2s, 4s
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      if (signal?.aborted) return;
      console.log(`[Relay] Reconnect attempt ${attempt + 1}/4...`);
    }

    try {
      const response = await fetch(url, signal ? { signal } : {});

      if (response.status === 404) {
        // Relay job not found (server restarted or cleaned up) — cannot be resumed.
        localStorage.removeItem(ACTIVE_RELAY_KEY);
        useChatStore.getState().completeRelay();
        return;
      }

      if (!response.ok || !response.body) {
        console.error('[Relay] Events endpoint error:', response.status);
        localStorage.removeItem(ACTIVE_RELAY_KEY);
        useChatStore.getState().completeRelay();
        return;
      }

      await parseRelayStream(response.body, handleEvent);
      return; // stream completed successfully — stop retrying
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err; // propagate Stop button

      // Network error (e.g. iOS "Load failed" after unlock). Retry if attempts remain.
      if (attempt < 3) {
        console.warn(`[Relay] Connect attempt ${attempt + 1}/4 failed, retrying:`, err);
        continue;
      }
      // All retries exhausted
      console.error('[Relay] All reconnect attempts failed:', err);
      localStorage.removeItem(ACTIVE_RELAY_KEY);
      useChatStore.getState().completeRelay();
    }
  }
}

// ---------------------------------------------------------------------------
// executeRelay — initiates a new relay session
// ---------------------------------------------------------------------------

export async function executeRelay(
  sessionId: string | null,
  userMessage: string
): Promise<string> {
  const configStore = useConfigStore.getState();
  const enabledModels = configStore.getEnabledModels();
  if (enabledModels.length === 0) return sessionId || '';

  if (!sessionId) {
    sessionId = await createSession(userMessage);
    useChatStore.getState().setActiveSession(sessionId);
  }

  const currentSessionId = sessionId;

  // Display user message immediately
  const userMsg: ChatMessage = {
    id: nanoid(),
    sessionId: currentSessionId,
    role: 'user',
    content: userMessage,
    timestamp: Date.now(),
  };
  useChatStore.getState().appendMessage(userMsg);
  useChatStore.getState().startRelay();
  addMessage(userMsg).catch((err) =>
    console.error('[Relay] Failed to save user message:', err)
  );

  // Build prior context from persisted compaction summary + uncompacted recent turns
  const chatState = useChatStore.getState();
  const existingMessages = chatState.messages;
  const priorContext = buildEffectiveContext(
    existingMessages,
    currentSessionId,
    {
      summary: chatState.compactedSummary,
      untilTimestamp: chatState.compactedUntilTimestamp,
      throughId: chatState.compactedThroughId,
    },
    userMsg.id
  );

  const models = enabledModels.map((m) => ({
    id: m.id,
    modelId: m.modelId,
    providerId: m.providerId,
    displayName: m.displayName || m.modelId,
    apiKey: m.isPreset ? undefined : (m.apiKey || undefined),
    isPreset: m.isPreset,
    baseUrl: m.baseUrl || undefined,
  }));

  const abortController = new AbortController();
  useChatStore.getState().setAbortController(abortController);

  const existingIds = new Set(existingMessages.map((m) => m.id));

  // Unique ID for this relay run — prevents ID collisions across turns on the same session
  // while remaining stable for reconnects (stored in localStorage)
  const relayRunId = nanoid(8);
  const { handleEvent, isEnded } = createEventProcessor(currentSessionId, existingIds, relayRunId);

  // Mark relay as active — survives page reload (e.g. iOS Safari killing JS context)
  localStorage.setItem(ACTIVE_RELAY_KEY, JSON.stringify({ sessionId: currentSessionId, relayRunId }));

  const locale = useLocaleStore.getState().locale;
  try {
    const response = await fetch('/api/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: currentSessionId,
        query: userMessage,
        maxRounds: configStore.maxRounds,
        models,
        priorContext,
        locale,
        // Report generation is now handled by the client-side voting flow.
        // The "Conclude Discussion" button appears after relay_done and triggers
        // report generation with voting results included.
        generateReport: false,
      }),
      signal: abortController.signal,
    });

    if (!response.ok) {
      if (response.status === 402) {
        // Credits insufficient — show tier-aware upgrade modal
        const body = await response.json().catch(() => ({}));
        localStorage.removeItem(ACTIVE_RELAY_KEY);
        useChatStore.getState().errorRelay('CREDITS_INSUFFICIENT');
        useUIStore.getState().openCreditsModal(
          body.required ?? 0,
          body.balance ?? 0,
          'insufficient',
          undefined,
          {
            planTier: body.planTier,
            usagePercent: typeof body.usagePercent === 'number' ? body.usagePercent : undefined,
          }
        );
        return currentSessionId;
      }

      if (response.status === 403 || response.status === 409) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        if (response.status === 403 && body.error === 'SUBSCRIPTION_REQUIRED') {
          localStorage.removeItem(ACTIVE_RELAY_KEY);
          useChatStore.getState().errorRelay('SUBSCRIPTION_REQUIRED');
          useUIStore.getState().openCreditsModal(0, 0, 'subscription');
          return currentSessionId;
        }
        if (response.status === 409 && body.error === 'DEBATE_ALREADY_RUNNING') {
          localStorage.removeItem(ACTIVE_RELAY_KEY);
          useChatStore.getState().errorRelay('DEBATE_ALREADY_RUNNING');
          useUIStore.getState().openCreditsModal(0, 0, 'busy');
          return currentSessionId;
        }
        throw new Error(`Relay API error ${response.status}: ${JSON.stringify(body)}`);
      }

      const errorText = await response.text();
      throw new Error(`Relay API error ${response.status}: ${errorText}`);
    }

    if (!response.body) throw new Error('No response body from /api/relay');

    try {
      await parseRelayStream(response.body, handleEvent);
    } catch (streamErr) {
      // Re-throw Stop-button aborts; for network errors fall through to reconnect below.
      if (streamErr instanceof Error && streamErr.name === 'AbortError') throw streamErr;
      console.warn('[Relay] Initial stream interrupted, relay may still be running server-side:', streamErr);
    }

    // Stream ended (normally or due to network drop) — check if relay fully completed.
    if (!isEnded()) {
      console.warn('[Relay] Stream closed without relay_done — reconnecting to server-side relay');
      await connectAndProcess(currentSessionId, handleEvent);
      if (!isEnded()) {
        localStorage.removeItem(ACTIVE_RELAY_KEY);
        useChatStore.getState().completeRelay();
      }
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      // User explicitly clicked Stop — abort the server-side relay too
      localStorage.removeItem(ACTIVE_RELAY_KEY);
      fetch('/api/relay/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: currentSessionId }),
      }).catch(() => {});
      useChatStore.getState().stopRelay();
    } else {
      localStorage.removeItem(ACTIVE_RELAY_KEY);
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error('[Relay] Stream fetch error:', err);
      useChatStore.getState().errorRelay(message);
    }
  }

  return currentSessionId;
}

// ---------------------------------------------------------------------------
// reconnectRelay — called after page reload to resume an in-progress relay
// ---------------------------------------------------------------------------

export async function reconnectRelay(sessionId: string): Promise<void> {
  // Load existing messages (including persisted compaction state) from IndexedDB
  const existing = await getSessionMessages(sessionId);
  const { compaction, visibleMessages } = extractCompactionState(existing);
  const existingIds = new Set(visibleMessages.map((m) => m.id));

  useChatStore.getState().setActiveSession(sessionId);
  const storeIds = new Set(useChatStore.getState().messages.map((m) => m.id));
  if (storeIds.size === 0) {
    useChatStore.getState().setMessages(existing);
  } else {
    for (const msg of visibleMessages) {
      if (!storeIds.has(msg.id)) {
        useChatStore.getState().appendMessage(msg);
      }
    }
    if (compaction.summary) {
      useChatStore
        .getState()
        .setCompactionState(compaction.summary, compaction.untilTimestamp, compaction.throughId);
    }
  }

  const abortController = new AbortController();
  useChatStore.getState().setAbortController(abortController);
  useChatStore.getState().startRelay();

  // Recover the relayRunId saved when the relay was first started so that
  // reconstructed message IDs match what was already saved to IndexedDB
  const storedRelay = JSON.parse(localStorage.getItem(ACTIVE_RELAY_KEY) || '{}');
  const relayRunId = storedRelay.relayRunId || nanoid(8);
  const { handleEvent, isEnded } = createEventProcessor(sessionId, existingIds, relayRunId);

  try {
    await connectAndProcess(sessionId, handleEvent, abortController.signal);

    if (!isEnded()) {
      // Stream ended without relay_done — clean up gracefully
      localStorage.removeItem(ACTIVE_RELAY_KEY);
      useChatStore.getState().completeRelay();
    }
  } catch (err) {
    localStorage.removeItem(ACTIVE_RELAY_KEY);
    if (err instanceof Error && err.name === 'AbortError') {
      useChatStore.getState().stopRelay();
    } else {
      console.error('[Relay] Reconnect error:', err);
      useChatStore.getState().completeRelay();
    }
  }
}

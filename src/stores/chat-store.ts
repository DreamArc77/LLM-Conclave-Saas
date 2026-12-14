'use client';

import { create } from 'zustand';
import {
  decodeCompactionWatermark,
  extractCompactionState,
  isCompactionRecord,
} from '@/lib/context/compaction-record';
import type { ChatMessage, RelayStatus } from '@/types/chat';

interface RelayState {
  status: RelayStatus;
  currentModelIndex: number;
  currentModelName: string;
  streamingContent: string;
  streamingThinking: string;
  abortController: AbortController | null;
  round: number;
  startedAt: number | null;
}

interface ChatState {
  activeSessionId: string | null;
  relay: RelayState;
  messages: ChatMessage[];
  compactedSummary: string | null;
  compactedUntilTimestamp: number | null;
  compactedThroughId: string | null;

  setActiveSession: (sessionId: string | null) => void;
  setMessages: (messages: ChatMessage[]) => void;
  appendMessage: (message: ChatMessage) => void;
  updateStreamingContent: (content: string) => void;
  updateStreamingThinking: (thinking: string) => void;
  startRelay: () => void;
  advanceRelay: (modelIndex: number, modelName: string) => void;
  setRelayRound: (round: number) => void;
  stopRelay: () => void;
  errorRelay: (errorMsg: string) => void;
  completeRelay: () => void;
  setAbortController: (ac: AbortController | null) => void;
  updateMessage: (id: string, updates: Partial<ChatMessage>) => void;
  clearMessages: () => void;
  setCompactionState: (
    summary: string | null,
    untilTimestamp: number | null,
    throughId: string | null
  ) => void;
}

const initialRelay: RelayState = {
  status: 'idle',
  currentModelIndex: -1,
  currentModelName: '',
  streamingContent: '',
  streamingThinking: '',
  abortController: null,
  round: -1,
  startedAt: null,
};

export const useChatStore = create<ChatState>()((set) => ({
  activeSessionId: null,
  relay: { ...initialRelay },
  messages: [],
  compactedSummary: null,
  compactedUntilTimestamp: null,
  compactedThroughId: null,

  setActiveSession: (sessionId) =>
    set((state) =>
      sessionId === state.activeSessionId
        ? { activeSessionId: sessionId }
        : {
            activeSessionId: sessionId,
            compactedSummary: null,
            compactedUntilTimestamp: null,
            compactedThroughId: null,
          }
    ),

  setMessages: (messages) => {
    const { compaction, visibleMessages } = extractCompactionState(messages);
    set({
      messages: visibleMessages,
      compactedSummary: compaction.summary,
      compactedUntilTimestamp: compaction.untilTimestamp,
      compactedThroughId: compaction.throughId,
    });
  },

  appendMessage: (message) =>
    set((state) => {
      if (isCompactionRecord(message)) {
        const meta = decodeCompactionWatermark(message.modelId);
        return {
          compactedSummary: message.content || null,
          compactedUntilTimestamp: meta.untilTimestamp,
          compactedThroughId: meta.throughId,
        };
      }
      return { messages: [...state.messages, message] };
    }),

  updateStreamingContent: (content) =>
    set((state) => ({
      relay: { ...state.relay, streamingContent: content },
    })),

  updateStreamingThinking: (thinking) =>
    set((state) => ({
      relay: { ...state.relay, streamingThinking: thinking },
    })),

  startRelay: () =>
    set((state) => ({
      relay: {
        ...state.relay,
        status: 'running',
        currentModelIndex: -1,
        currentModelName: '',
        streamingContent: '',
        streamingThinking: '',
        round: -1,
        startedAt: Date.now(),
      },
    })),

  advanceRelay: (modelIndex, modelName) =>
    set((state) => ({
      relay: {
        ...state.relay,
        currentModelIndex: modelIndex,
        currentModelName: modelName,
        streamingContent: '',
        streamingThinking: '',
      },
    })),

  setRelayRound: (round) =>
    set((state) => ({
      relay: { ...state.relay, round },
    })),

  stopRelay: () =>
    set(() => ({
      relay: { ...initialRelay, abortController: null },
    })),

  errorRelay: (_errorMsg) =>
    set(() => ({
      relay: { ...initialRelay, status: 'error' },
    })),

  completeRelay: () =>
    set(() => ({
      relay: { ...initialRelay },
    })),

  setAbortController: (ac) =>
    set((state) => ({
      relay: { ...state.relay, abortController: ac },
    })),

  updateMessage: (id, updates) =>
    set((state) => ({
      messages: state.messages.map((m) => (m.id === id ? { ...m, ...updates } : m)),
    })),

  clearMessages: () =>
    set({
      messages: [],
      compactedSummary: null,
      compactedUntilTimestamp: null,
      compactedThroughId: null,
    }),

  setCompactionState: (summary, untilTimestamp, throughId) =>
    set({
      compactedSummary: summary,
      compactedUntilTimestamp: untilTimestamp,
      compactedThroughId: throughId,
    }),
}));

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { useChatStore } from '@/stores/chat-store';
import { MessageBubble } from './MessageBubble';
import { StreamingBubble } from './StreamingBubble';
import { useT } from '@/hooks/useT';

export function ChatArea() {
  const messages = useChatStore((s) => s.messages);
  const relayStatus = useChatStore((s) => s.relay.status);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastScrolledUserMsgId = useRef<string | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const t = useT();

  const updateScrollIndicator = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowJumpToBottom(distanceFromBottom > 180);
  }, []);

  // Only scroll once when the user submits a brand-new message — never auto-scroll
  // during AI streaming so the screen stays rock-steady with zero jitter.
  useEffect(() => {
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'user') return;
    if (lastScrolledUserMsgId.current === last.id) return;
    lastScrolledUserMsgId.current = last.id;

    const el = scrollRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
  }, [messages]);

  useEffect(() => {
    const rafId = requestAnimationFrame(updateScrollIndicator);
    return () => cancelAnimationFrame(rafId);
  }, [messages.length, relayStatus, updateScrollIndicator]);

  const handleJumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  if (messages.length === 0 && relayStatus === 'idle') {
    return (
      <div
        ref={scrollRef}
        className="flex-1 flex items-center justify-center overflow-y-auto px-4"
      >
        <div className="text-center max-w-sm">
          <h2 className="text-2xl font-semibold mb-3 text-gray-500 dark:text-gray-300">
            LLM Conclave
          </h2>
          <p className="text-sm text-gray-400">{t('chat.welcomeDesc')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollRef}
        onScroll={updateScrollIndicator}
        className="flex-1 overflow-y-auto px-4 py-6"
      >
        <div className="max-w-3xl mx-auto pb-8">
          {messages.map((msg) => (
            <MessageBubble key={msg.id} message={msg} />
          ))}
          <StreamingBubble />
        </div>
      </div>

      {showJumpToBottom && (
        <button
          type="button"
          onClick={handleJumpToBottom}
          aria-label={t('chat.scrollToBottom')}
          className="absolute bottom-4 left-1/2 -translate-x-1/2 inline-flex items-center justify-center w-9 h-9 rounded-full bg-white/95 dark:bg-gray-800/95 border border-gray-200 dark:border-gray-700 shadow-md text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-all"
        >
          <ArrowDown className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

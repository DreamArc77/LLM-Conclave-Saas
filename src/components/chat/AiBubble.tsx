'use client';

import { useState, useRef, useEffect } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { ModelLogo } from '@/components/common/ModelLogo';
import { useT } from '@/hooks/useT';
import type { ChatMessage } from '@/types/chat';
import { ThinkingBlock } from './ThinkingBlock';
import { ChatMarkdown } from './ChatMarkdown';

// Only show collapse toggle when content is taller than this (px)
const COLLAPSE_THRESHOLD = 280;
// Collapsed height = ~3.5 lines
const COLLAPSED_HEIGHT = '6rem';

interface AiBubbleProps {
  message: ChatMessage;
  isStreaming?: boolean;
}

export function AiBubble({ message, isStreaming }: AiBubbleProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [canCollapse, setCanCollapse] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const t = useT();

  // After streaming ends, check if content is tall enough to warrant collapsing
  useEffect(() => {
    if (isStreaming) return;
    const el = contentRef.current;
    if (!el) return;
    if (el.scrollHeight > COLLAPSE_THRESHOLD) {
      setCanCollapse(true);
    }
  }, [isStreaming, message.content]);

  return (
    <div className="mb-6">
      <div className="flex items-center gap-2.5 mb-1.5">
        {message.modelId && (
          <ModelLogo
            modelId={message.modelId}
            displayName={message.displayName || message.modelId}
            size={22}
          />
        )}
        <span className="text-sm font-semibold text-gray-800 dark:text-gray-100">
          {message.displayName || message.modelId}
        </span>
        {canCollapse && !isStreaming && (
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="ml-auto flex items-center gap-0.5 text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 transition-colors"
          >
            {collapsed ? (
              <>
                <ChevronDown className="w-3.5 h-3.5" />
                {t('chat.expand')}
              </>
            ) : (
              <>
                <ChevronUp className="w-3.5 h-3.5" />
                {t('chat.collapse')}
              </>
            )}
          </button>
        )}
      </div>

      <div className="pl-[32px]">
        {message.thinking && (
          <ThinkingBlock thinking={message.thinking} isThinkingActive={false} />
        )}

        <div
          className="relative"
          style={
            collapsed
              ? { maxHeight: COLLAPSED_HEIGHT, overflow: 'hidden' }
              : undefined
          }
        >
          <div ref={contentRef} className="text-gray-900 dark:text-gray-100">
            <ChatMarkdown content={message.content} isStreaming={Boolean(isStreaming)} />
          </div>
          {collapsed && (
            <div className="absolute bottom-0 left-0 right-0 h-12 bg-gradient-to-t from-white dark:from-gray-900 to-transparent pointer-events-none" />
          )}
        </div>
      </div>
    </div>
  );
}

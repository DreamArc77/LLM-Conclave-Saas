'use client';

import { Clock } from 'lucide-react';
import { ModelLogo } from '@/components/common/ModelLogo';
import type { ChatMessage } from '@/types/chat';
import { useT } from '@/hooks/useT';

interface ErrorBubbleProps {
  message: ChatMessage;
}

export function ErrorBubble({ message }: ErrorBubbleProps) {
  const t = useT();
  const displayName = message.displayName || message.modelId;

  return (
    <div className="mb-6">
      {displayName && (
        <div className="flex items-center gap-2.5 mb-1.5">
          {message.modelId && (
            <ModelLogo modelId={message.modelId} displayName={displayName} size={22} />
          )}
          <span className="text-sm font-semibold text-gray-800 dark:text-gray-100">
            {displayName}
          </span>
        </div>
      )}
      <div className={displayName ? 'pl-[32px]' : ''}>
        <div className="inline-flex items-center gap-2 rounded-xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-800/60 px-3.5 py-2.5 text-sm text-amber-800 dark:text-amber-200">
          <Clock className="w-4 h-4 text-amber-500 dark:text-amber-400 shrink-0" />
          <span>{message.errorMessage || t('chat.modelBusyError')}</span>
        </div>
      </div>
    </div>
  );
}

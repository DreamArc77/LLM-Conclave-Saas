'use client';

import { useChatStore } from '@/stores/chat-store';
import { useConfigStore } from '@/stores/config-store';
import { ModelLogo } from '@/components/common/ModelLogo';
import { useSmoothStream } from '@/hooks/useSmoothStream';
import { useT } from '@/hooks/useT';
import { ThinkingBlock } from './ThinkingBlock';
import { ChatMarkdown } from './ChatMarkdown';

export function StreamingBubble() {
  const relay = useChatStore((s) => s.relay);
  const models = useConfigStore((s) => s.models);
  const t = useT();

  const isRunning = relay.status === 'running';
  const enabledModels = models.filter((m) => m.enabled);
  const activeModel =
    relay.currentModelIndex >= 0
      ? enabledModels[relay.currentModelIndex]
      : enabledModels[0];

  const streamKey = `${relay.startedAt ?? 0}-${relay.round}-${relay.currentModelIndex}`;
  const smoothThinking = useSmoothStream(
    relay.streamingThinking,
    isRunning,
    `${streamKey}-t`
  );
  const smoothContent = useSmoothStream(
    relay.streamingContent,
    isRunning,
    `${streamKey}-c`
  );

  if (!isRunning) return null;

  const displayName =
    relay.currentModelName || activeModel?.displayName || activeModel?.modelId || '';
  const hasThinking = smoothThinking.trim().length > 0;
  const hasContent = smoothContent.length > 0;

  return (
    <div className="mb-6">
      <div className="flex items-center gap-2.5 mb-1.5">
        {activeModel?.modelId && (
          <ModelLogo
            modelId={activeModel.modelId}
            displayName={displayName}
            size={22}
          />
        )}
        <span className="text-sm font-semibold text-gray-800 dark:text-gray-100">
          {displayName}
        </span>
      </div>

      <div className="pl-[32px]">
        {hasThinking && (
          <ThinkingBlock
            key={streamKey}
            thinking={smoothThinking}
            isThinkingActive={!hasContent}
          />
        )}

        {hasContent ? (
          <div className="text-gray-900 dark:text-gray-100">
            <ChatMarkdown content={smoothContent} isStreaming={true} />
          </div>
        ) : !hasThinking ? (
          <div
            className="flex items-center gap-1.5 py-2.5"
            role="status"
            aria-label={t('chat.thinking')}
          >
            <span className="gemini-dot" style={{ animationDelay: '0ms' }} />
            <span className="gemini-dot" style={{ animationDelay: '160ms' }} />
            <span className="gemini-dot" style={{ animationDelay: '320ms' }} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

'use client';

import { memo } from 'react';
import { Streamdown } from 'streamdown';

interface ChatMarkdownProps {
  content: string;
  isStreaming?: boolean;
}

const STREAMING_ANIMATION = {
  animation: 'fadeIn' as const,
  duration: 200,
  easing: 'ease-out',
  sep: 'char' as const,
  stagger: 8,
};

const STREAMDOWN_CONTROLS = {
  code: true,
  table: false,
  mermaid: false,
};

const LINK_SAFETY = {
  enabled: false,
};

export const ChatMarkdown = memo(function ChatMarkdown({
  content,
  isStreaming = false,
}: ChatMarkdownProps) {
  return (
    <Streamdown
      mode={isStreaming ? 'streaming' : 'static'}
      isAnimating={isStreaming}
      animated={isStreaming ? STREAMING_ANIMATION : false}
      controls={STREAMDOWN_CONTROLS}
      linkSafety={LINK_SAFETY}
      className="chat-markdown"
    >
      {content}
    </Streamdown>
  );
});

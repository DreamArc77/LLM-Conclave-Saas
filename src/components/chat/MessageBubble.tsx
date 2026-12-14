'use client';

import { UserBubble } from './UserBubble';
import { AiBubble } from './AiBubble';
import { ErrorBubble } from './ErrorBubble';
import { SystemBubble } from './SystemBubble';
import { VotingBubble } from './VotingBubble';
import { isCompactionRecord } from '@/lib/context/compaction-record';
import type { ChatMessage } from '@/types/chat';

interface MessageBubbleProps {
  message: ChatMessage;
}

export function MessageBubble({ message }: MessageBubbleProps) {
  if (isCompactionRecord(message)) {
    return null;
  }

  if (message.voteCard) {
    return <VotingBubble message={message} />;
  }

  if (message.isSystem) {
    return <SystemBubble message={message} />;
  }

  if (message.role === 'user') {
    return <UserBubble message={message} />;
  }

  if (message.isError) {
    return <ErrorBubble message={message} />;
  }

  return <AiBubble message={message} />;
}

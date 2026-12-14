'use client';

import { useState } from 'react';
import { ChevronDown, Sparkles } from 'lucide-react';
import { useT } from '@/hooks/useT';

interface ThinkingBlockProps {
  thinking: string;
  /** True while the model is actively streaming thoughts and has not emitted answer text yet. */
  isThinkingActive: boolean;
}

/**
 * Extracts the latest Markdown bold heading (e.g. `**Evaluating options**`)
 * emitted by modern reasoning models (Gemini, OpenAI, Claude) for the compact
 * Gemini-style live status line.
 */
function extractLatestThoughtHeading(thinking: string): string | null {
  const matches = thinking.match(/\*\*([^*\n]{2,72})\*\*/g);
  if (!matches || matches.length === 0) return null;
  const last = matches[matches.length - 1]
    .replace(/^\*\*/, '')
    .replace(/\*\*$/, '')
    .trim();
  return last.length >= 2 ? last : null;
}

export function ThinkingBlock({ thinking, isThinkingActive }: ThinkingBlockProps) {
  const [userOverride, setUserOverride] = useState<boolean | null>(null);
  const t = useT();

  const trimmed = thinking.trim();
  if (!trimmed) return null;

  // Auto-expand while actively thinking; auto-collapse as soon as answer starts
  // (or on completed messages) unless the user manually toggled it.
  const isOpen = userOverride !== null ? userOverride : isThinkingActive;
  const latestHeading = isThinkingActive ? extractLatestThoughtHeading(trimmed) : null;

  const label = isThinkingActive
    ? latestHeading
      ? `${t('chat.thinkingActive')} · ${latestHeading}`
      : t('chat.thinkingActive')
    : t('chat.thinkingDone');

  return (
    <div className="mb-2.5">
      <button
        type="button"
        onClick={() => setUserOverride(!isOpen)}
        className="group inline-flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors select-none py-0.5"
        aria-expanded={isOpen}
      >
        <Sparkles
          className={`w-3.5 h-3.5 shrink-0 ${
            isThinkingActive
              ? 'text-indigo-500 dark:text-indigo-400 animate-pulse'
              : 'text-gray-400 dark:text-gray-500 group-hover:text-gray-500 dark:group-hover:text-gray-300'
          }`}
        />
        <span
          className={`max-w-[260px] sm:max-w-md truncate font-medium ${
            isThinkingActive ? 'gemini-thinking-shimmer' : ''
          }`}
        >
          {label}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 text-gray-400 transition-transform duration-200 ${
            isOpen ? 'rotate-180' : ''
          }`}
        />
      </button>

      {isOpen && (
        <div className="mt-1.5 pl-3.5 border-l-2 border-gray-200 dark:border-gray-700/80 max-h-52 overflow-y-auto">
          <div className="text-[13px] leading-relaxed text-gray-500 dark:text-gray-400 whitespace-pre-wrap break-words font-normal">
            {trimmed}
          </div>
        </div>
      )}
    </div>
  );
}

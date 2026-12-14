'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Safely advances a string index without splitting UTF-16 surrogate pairs
 * (emojis, rare CJK characters).
 */
function advanceIndexSafely(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return Math.min(index, text.length);
  const code = text.charCodeAt(index - 1);
  // High surrogate (0xD800–0xDBFF) — include its trailing low surrogate
  if (code >= 0xd800 && code <= 0xdbff && index < text.length) {
    return index + 1;
  }
  return index;
}

/**
 * Paces bursty SSE text updates into a fluid 60fps stream.
 * - Dynamically scales step size with backlog so fast streams never lag behind.
 * - Immediately resets when `resetKey` changes or `targetText` shrinks.
 * - Returns `targetText` verbatim when `active` is false.
 */
export function useSmoothStream(
  targetText: string,
  active: boolean,
  resetKey: string | number
): string {
  const [state, setState] = useState<{ key: string | number; len: number }>({
    key: resetKey,
    len: active ? 0 : targetText.length,
  });

  const targetRef = useRef(targetText);
  const activeRef = useRef(active);
  const resetKeyRef = useRef(resetKey);

  useEffect(() => {
    targetRef.current = targetText;
    activeRef.current = active;
    resetKeyRef.current = resetKey;
  });

  useEffect(() => {
    if (!active) return;

    let rafId: number | null = null;

    const tick = () => {
      rafId = null;
      const target = targetRef.current;
      const currentKey = resetKeyRef.current;

      setState((prev) => {
        const baseLen = prev.key === currentKey ? Math.min(prev.len, target.length) : 0;
        const remaining = target.length - baseLen;

        if (remaining <= 0) {
          if (prev.key !== currentKey || prev.len !== baseLen) {
            return { key: currentKey, len: baseLen };
          }
          return prev;
        }

        // Smooth dynamic pacing: gently drips short chunks (~2-4 chars/frame)
        // and smoothly accelerates on large bursts so output stays responsive.
        const step =
          remaining > 180
            ? Math.ceil(remaining / 4)
            : remaining > 60
              ? Math.ceil(remaining / 6)
              : Math.max(2, Math.ceil(remaining / 8));

        const nextLen = advanceIndexSafely(target, Math.min(target.length, baseLen + step));
        if (nextLen < target.length && activeRef.current) {
          rafId = requestAnimationFrame(tick);
        }
        return { key: currentKey, len: nextLen };
      });
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [targetText, active, resetKey]);

  if (!active) return targetText;
  if (state.key !== resetKey) return '';
  if (state.len >= targetText.length) return targetText;
  return targetText.slice(0, state.len);
}

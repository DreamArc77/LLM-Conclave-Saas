'use client';

import { useEffect } from 'react';
import { ArrowRight, Sparkles, X } from 'lucide-react';
import { ModelLogo } from '@/components/common/ModelLogo';
import {
  MODEL_UPDATE_DATE_LABEL,
  MODEL_UPDATE_SPOTLIGHTS,
  MODEL_UPDATE_UPGRADES,
} from '@/config/model-updates';
import { useT } from '@/hooks/useT';

interface ModelUpdateModalProps {
  open: boolean;
  onConfirm: () => void;
  onDismiss: () => void;
}

export function ModelUpdateModal({
  open,
  onConfirm,
  onDismiss,
}: ModelUpdateModalProps) {
  const t = useT();

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDismiss();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onDismiss]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-[2px]"
      onClick={onDismiss}
      role="dialog"
      aria-modal="true"
      aria-labelledby="model-update-title"
    >
      <div
        className="relative w-full max-w-[460px] overflow-hidden rounded-2xl bg-white dark:bg-[#13151a] border border-gray-200/90 dark:border-white/10 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Subtle ambient Codex/Antigravity top glow */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-28 opacity-80 dark:opacity-60"
          style={{
            background:
              'radial-gradient(120% 90% at 50% -10%, rgba(99, 102, 241, 0.22) 0%, rgba(56, 189, 248, 0.08) 48%, transparent 100%)',
          }}
        />

        {/* Close button */}
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t('billing.close')}
          className="absolute top-4 right-4 z-10 inline-flex items-center justify-center w-7 h-7 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>

        {/* Header */}
        <div className="relative px-6 pt-6 pb-4">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold tracking-wide uppercase bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-400/20 mb-3">
            <Sparkles className="w-3 h-3" />
            <span>{t('modelUpdate.eyebrow')}</span>
            <span className="opacity-50">·</span>
            <span>{MODEL_UPDATE_DATE_LABEL}</span>
          </div>

          <h2
            id="model-update-title"
            className="text-xl font-semibold tracking-tight text-gray-900 dark:text-white pr-6"
          >
            {t('modelUpdate.title')}
          </h2>
          <p className="mt-1.5 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
            {t('modelUpdate.subtitle')}
          </p>
        </div>

        {/* Spotlight Ultra Models */}
        <div className="relative px-6 space-y-2.5">
          {MODEL_UPDATE_SPOTLIGHTS.map((item) => (
            <div
              key={item.modelId}
              className="flex items-start gap-3 rounded-xl px-3.5 py-3 bg-gray-50/90 dark:bg-white/[0.04] border border-gray-200/70 dark:border-white/[0.08]"
            >
              <div className="mt-0.5 shrink-0">
                <ModelLogo
                  modelId={item.modelId}
                  displayName={item.displayName}
                  size={24}
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                    {item.displayName}
                  </span>
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold tracking-wide uppercase bg-gradient-to-r from-indigo-500/15 to-violet-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-500/25">
                    {item.badge}
                  </span>
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                  {t(item.descKey)}
                </p>
              </div>
            </div>
          ))}
        </div>

        {/* Also Upgraded Compact Grid */}
        <div className="relative px-6 pt-4 pb-5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-gray-400 dark:text-gray-500 mb-2">
            {t('modelUpdate.alsoUpgraded')}
          </div>
          <div className="grid grid-cols-2 gap-2">
            {MODEL_UPDATE_UPGRADES.map((item) => (
              <div
                key={item.modelId}
                className="flex items-center gap-2 rounded-lg px-2.5 py-2 bg-gray-50/70 dark:bg-white/[0.03] border border-gray-200/60 dark:border-white/[0.06]"
              >
                <ModelLogo
                  modelId={item.modelId}
                  displayName={item.displayName}
                  size={18}
                />
                <span className="text-xs font-medium text-gray-800 dark:text-gray-200 truncate">
                  {item.displayName}
                </span>
                {item.badge === 'Free' && (
                  <span className="ml-auto shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                    {t('modelUpdate.freeBadge')}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="relative flex items-center justify-end gap-2.5 px-6 py-4 bg-gray-50/80 dark:bg-white/[0.02] border-t border-gray-100 dark:border-white/[0.07]">
          <button
            type="button"
            onClick={onDismiss}
            className="px-3.5 py-2 rounded-xl text-sm font-medium text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 hover:bg-gray-200/60 dark:hover:bg-white/10 transition-colors"
          >
            {t('modelUpdate.later')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-medium bg-gray-900 text-white hover:bg-gray-800 dark:bg-white dark:text-gray-900 dark:hover:bg-gray-100 shadow-sm transition-colors"
          >
            <span>{t('modelUpdate.confirm')}</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}

'use client';

import Link from 'next/link';
import { ArrowUpRight, Check, Crown, Gauge, Sparkles } from 'lucide-react';
import { useUIStore } from '@/stores/ui-store';
import { useT } from '@/hooks/useT';
import { interpolate } from '@/i18n';
import type { PlanTier } from '@/config/credit-packages';

const TIER_LABEL_KEY: Record<PlanTier, string> = {
  free: 'billing.tierFree',
  lite: 'billing.tierLite',
  pro: 'billing.tierPro',
  max: 'billing.tierMax',
};

export function InsufficientCreditsModal() {
  const creditsModal = useUIStore((s) => s.creditsModal);
  const closeCreditsModal = useUIStore((s) => s.closeCreditsModal);
  const t = useT();

  if (!creditsModal) return null;

  const { reason, modelName, planTier } = creditsModal;
  const effectiveTier: PlanTier = planTier ?? 'free';
  const isInsufficient = reason === 'insufficient';
  const isPaidTierUpgrade = isInsufficient && (effectiveTier === 'lite' || effectiveTier === 'pro');
  const isMaxExtend = isInsufficient && effectiveTier === 'max';
  const isFreeLimit = isInsufficient && effectiveTier === 'free';

  const nextTier: 'pro' | 'max' | null =
    effectiveTier === 'lite' ? 'pro' : effectiveTier === 'pro' ? 'max' : null;
  const tierLabel = t(TIER_LABEL_KEY[effectiveTier]);
  const nextTierLabel = nextTier ? t(TIER_LABEL_KEY[nextTier]) : '';

  let title: string;
  let body: string;
  let ctaLabel = t('billing.topUp');
  let ctaHref = '/account#plans';

  if (reason === 'subscription') {
    title = t('billing.subscriptionTitle');
    body = modelName
      ? interpolate(t('billing.subscriptionModelBody'), { model: modelName })
      : t('billing.subscriptionBody');
  } else if (reason === 'busy') {
    title = t('billing.busyTitle');
    body = t('billing.busyBody');
  } else if (isPaidTierUpgrade && nextTier) {
    title = interpolate(t('billing.insufficientUpgradeTitle'), { tier: tierLabel });
    body = interpolate(t('billing.insufficientUpgradeBody'), {
      tier: tierLabel,
      nextTier: nextTierLabel,
    });
    ctaLabel = interpolate(t('billing.insufficientUpgradeCta'), { nextTier: nextTierLabel });
    ctaHref = `/account?upgrade=${nextTier}#plans`;
  } else if (isMaxExtend) {
    title = t('billing.insufficientMaxTitle');
    body = t('billing.insufficientMaxBody');
    ctaLabel = t('billing.insufficientMaxCta');
    ctaHref = '/account#plans';
  } else if (isFreeLimit) {
    title = t('billing.insufficientFreeTitle');
    body = t('billing.insufficientFreeBody');
    ctaLabel = t('billing.insufficientFreeCta');
    ctaHref = '/account#plans';
  } else {
    title = t('billing.insufficientTitle');
    body = t('billing.insufficientBody');
  }

  const iconBgClass =
    reason === 'subscription' || isFreeLimit
      ? 'bg-violet-100 dark:bg-violet-900/40'
      : isPaidTierUpgrade
        ? 'bg-blue-100 dark:bg-blue-900/40'
        : 'bg-amber-100 dark:bg-amber-900/40';

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/40 z-50"
        onClick={closeCreditsModal}
      />

      {/* Modal */}
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none">
        <div
          className={`bg-white dark:bg-gray-900 rounded-2xl shadow-xl border border-gray-200 dark:border-gray-700 w-full ${
            isFreeLimit || isPaidTierUpgrade ? 'max-w-md' : 'max-w-sm'
          } p-6 pointer-events-auto`}
        >
          <div className="flex items-center gap-2.5 mb-3">
            <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${iconBgClass}`}>
              {reason === 'subscription' || isFreeLimit ? (
                <Crown className="w-4 h-4 text-violet-600 dark:text-violet-300" />
              ) : isPaidTierUpgrade ? (
                <Sparkles className="w-4 h-4 text-blue-600 dark:text-blue-300" />
              ) : (
                <Gauge className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              )}
            </div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
              {title}
            </h2>
          </div>

          <p className="text-sm text-gray-600 dark:text-gray-400 mb-4 leading-relaxed">
            {body}
          </p>

          {/* Paid Lite/Pro hot-upgrade highlight card */}
          {isPaidTierUpgrade && nextTier && (
            <div className="mb-5 rounded-xl border border-blue-200/80 dark:border-blue-800/60 bg-gradient-to-br from-blue-50/80 via-indigo-50/40 to-white dark:from-blue-950/40 dark:via-indigo-950/20 dark:to-gray-900 px-3.5 py-3 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-700 dark:text-blue-300">
                <ArrowUpRight className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {interpolate(t('billing.insufficientUpgradeBadge'), {
                    tier: tierLabel,
                    nextTier: nextTierLabel,
                  })}
                </span>
              </div>
              <p className="text-xs text-gray-600 dark:text-gray-400">
                {t('billing.insufficientUpgradeCarryOver')}
              </p>
            </div>
          )}

          {/* Free starter limit value comparison card */}
          {isFreeLimit && (
            <ul className="mb-5 rounded-xl border border-gray-200/80 dark:border-gray-800 bg-gray-50/80 dark:bg-gray-800/50 px-3.5 py-3 space-y-2">
              {([
                'billing.insufficientFreeHighlight1',
                'billing.insufficientFreeHighlight2',
                'billing.insufficientFreeHighlight3',
              ] as const).map((key) => (
                <li
                  key={key}
                  className="flex items-start gap-2 text-xs leading-relaxed text-gray-700 dark:text-gray-300"
                >
                  <Check className="w-3.5 h-3.5 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
                  <span>{t(key)}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="flex gap-2">
            {reason !== 'busy' && (
              <Link
                href={ctaHref}
                onClick={closeCreditsModal}
                className={`flex-1 py-2.5 px-4 rounded-xl text-sm font-semibold text-white text-center transition-all ${
                  isPaidTierUpgrade || isFreeLimit
                    ? 'bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 shadow-sm'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {ctaLabel}
              </Link>
            )}
            <button
              onClick={closeCreditsModal}
              className="py-2.5 px-4 rounded-xl text-sm font-medium bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300 transition-colors"
            >
              {reason === 'subscription' ? t('billing.notNow') : t('billing.close')}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

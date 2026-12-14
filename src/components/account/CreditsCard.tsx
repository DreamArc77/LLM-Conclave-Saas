'use client';

import { Calendar, Crown, RefreshCw, Sparkles } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { interpolate } from '@/i18n';
import type { PlanTier } from '@/config/credit-packages';

interface Props {
  usagePercent: number;
  planTier: PlanTier;
  isYearly: boolean;
  planExpiresAt: string | null;
  cycleResetsAt: string | null;
}

const TIER_META: Record<
  PlanTier,
  { labelKey: string; badgeClass: string; barClass: string }
> = {
  free: {
    labelKey: 'billing.tierFree',
    badgeClass: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
    barClass: 'bg-gray-500 dark:bg-gray-400',
  },
  lite: {
    labelKey: 'billing.tierLite',
    badgeClass: 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
    barClass: 'bg-sky-500',
  },
  pro: {
    labelKey: 'billing.tierPro',
    badgeClass: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
    barClass: 'bg-gradient-to-r from-blue-600 to-indigo-500',
  },
  max: {
    labelKey: 'billing.tierMax',
    badgeClass: 'bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300',
    barClass: 'bg-gradient-to-r from-violet-600 to-fuchsia-500',
  },
};

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return iso.slice(0, 10);
  }
}

export function CreditsCard({
  usagePercent,
  planTier,
  isYearly,
  planExpiresAt,
  cycleResetsAt,
}: Props) {
  const t = useT();
  const meta = TIER_META[planTier];
  const barColor =
    usagePercent <= 10
      ? 'bg-red-500'
      : usagePercent <= 30
        ? 'bg-amber-500'
        : meta.barClass;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          {planTier === 'free' ? (
            <Sparkles className="w-5 h-5 text-gray-500 dark:text-gray-400" />
          ) : (
            <Crown className="w-5 h-5 text-amber-500" />
          )}
          <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
            {t('account.currentPlan')}
          </h2>
          <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${meta.badgeClass}`}>
            {t(meta.labelKey)}
            {planTier !== 'free' && (
              <span className="ml-1 opacity-80">
                · {isYearly ? t('billing.intervalYearlyShort') : t('billing.intervalMonthlyShort')}
              </span>
            )}
          </span>
        </div>

        <div className="flex items-baseline gap-1.5">
          <span className="text-xs text-gray-500 dark:text-gray-400">
            {t('account.remainingUsage')}
          </span>
          <span className="text-2xl font-bold tabular-nums text-gray-900 dark:text-gray-100">
            {usagePercent}%
          </span>
        </div>
      </div>

      {/* Progress bar */}
      <div className="w-full h-2.5 rounded-full bg-gray-100 dark:bg-gray-700/80 overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-500 ${barColor}`}
          style={{ width: `${usagePercent}%` }}
        />
      </div>

      {/* Meta footer: expiry / cycle reset / free hint */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
        {planTier === 'free' ? (
          <span>{t('account.freeUsageHint')}</span>
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {planExpiresAt && (
              <span className="inline-flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5" />
                {interpolate(t('account.validUntil'), { date: formatDate(planExpiresAt) })}
              </span>
            )}
            {isYearly && cycleResetsAt && (
              <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                <RefreshCw className="w-3.5 h-3.5" />
                {interpolate(t('account.nextQuotaReset'), { date: formatDate(cycleResetsAt) })}
              </span>
            )}
          </div>
        )}
        <span>
          {planTier === 'free' ? t('account.flagshipLockedNote') : t('account.flagshipUnlockedNote')}
        </span>
      </div>
    </div>
  );
}

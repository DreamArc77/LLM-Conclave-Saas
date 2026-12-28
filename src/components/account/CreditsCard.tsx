'use client';

import { useCallback, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Calendar,
  Crown,
  ExternalLink,
  Loader2,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { useT } from '@/hooks/useT';
import { interpolate } from '@/i18n';
import type { PlanTier } from '@/config/credit-packages';

interface Props {
  usagePercent: number;
  planTier: PlanTier;
  isYearly: boolean;
  planExpiresAt: string | null;
  cycleResetsAt: string | null;
  hasSubscription?: boolean;
  autoRenew?: boolean;
  subscriptionStatus?: string | null;
  cancelAtPeriodEnd?: boolean;
  isDevPreview?: boolean;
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
  hasSubscription = false,
  autoRenew = false,
  subscriptionStatus = null,
  cancelAtPeriodEnd = false,
  isDevPreview = false,
}: Props) {
  const t = useT();
  const [portalLoading, setPortalLoading] = useState(false);
  const [portalError, setPortalError] = useState<string | null>(null);

  const handleOpenPortal = useCallback(async () => {
    if (portalLoading || isDevPreview) return;
    setPortalError(null);
    setPortalLoading(true);
    try {
      const res = await fetch('/api/billing/portal', { method: 'POST' });
      const data = (await res.json()) as { url?: string; error?: string };
      if (res.ok && data.url) {
        window.location.assign(data.url);
        return;
      }
      setPortalError(data.error || t('account.portalError'));
      setPortalLoading(false);
    } catch {
      setPortalError(t('billing.networkError'));
      setPortalLoading(false);
    }
  }, [isDevPreview, portalLoading, t]);

  const meta = TIER_META[planTier];
  const barColor =
    usagePercent <= 10
      ? 'bg-red-500'
      : usagePercent <= 30
        ? 'bg-amber-500'
        : meta.barClass;

  const isPastDue = subscriptionStatus === 'past_due';
  const nextUpgradeTier: 'pro' | 'max' | null =
    planTier === 'lite' ? 'pro' : planTier === 'pro' ? 'max' : null;
  const showLowUsageUpgrade = Boolean(nextUpgradeTier && usagePercent <= 15);
  const nextUpgradeLabel = nextUpgradeTier
    ? t(TIER_META[nextUpgradeTier].labelKey)
    : '';

  return (
    <div className="space-y-4">
      {isPastDue && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 dark:border-amber-700/80 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>{t('account.pastDueNotice')}</span>
          </div>
          <button
            type="button"
            onClick={handleOpenPortal}
            disabled={portalLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-semibold bg-amber-600 hover:bg-amber-700 text-white transition-colors disabled:opacity-50"
          >
            {portalLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {t('account.updatePaymentMethod')}
          </button>
        </div>
      )}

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

      {/* Hot-upgrade callout for paid Lite / Pro users running low */}
      {showLowUsageUpgrade && nextUpgradeTier && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200/80 dark:border-blue-800/60 bg-gradient-to-r from-blue-50/90 via-indigo-50/50 to-white dark:from-blue-950/40 dark:via-indigo-950/20 dark:to-gray-900 px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-2 text-blue-900 dark:text-blue-200">
            <Sparkles className="w-4 h-4 shrink-0 text-blue-600 dark:text-blue-400" />
            <span>
              {interpolate(t('account.lowUsageUpgradeHint'), {
                nextTier: nextUpgradeLabel,
              })}
            </span>
          </div>
          <a
            href="#plans"
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg font-semibold bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white shadow-sm transition-all whitespace-nowrap"
          >
            <span>
              {interpolate(t('account.lowUsageUpgradeCta'), {
                nextTier: nextUpgradeLabel,
              })}
            </span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </a>
        </div>
      )}

      {/* Meta footer: expiry / renewal / cycle reset / manage subscription */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
        {planTier === 'free' ? (
          <span>{t('account.freeUsageHint')}</span>
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {planExpiresAt && (
              <span className="inline-flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5" />
                {autoRenew
                  ? interpolate(t('account.renewsOn'), { date: formatDate(planExpiresAt) })
                  : hasSubscription && cancelAtPeriodEnd
                    ? interpolate(t('account.cancelsOn'), { date: formatDate(planExpiresAt) })
                    : interpolate(t('account.validUntil'), { date: formatDate(planExpiresAt) })}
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

        <div className="flex items-center gap-3">
          <span>
            {planTier === 'free' ? t('account.flagshipLockedNote') : t('account.flagshipUnlockedNote')}
          </span>
          {hasSubscription && (
            <button
              type="button"
              onClick={handleOpenPortal}
              disabled={portalLoading}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 font-medium transition-colors disabled:opacity-50"
            >
              {portalLoading ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <ExternalLink className="w-3 h-3" />
              )}
              <span>{t('account.manageSubscription')}</span>
            </button>
          )}
        </div>
      </div>

      {portalError && (
        <p className="text-xs text-red-600 dark:text-red-400">{portalError}</p>
      )}
    </div>
  );
}

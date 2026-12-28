'use client';

import { useCallback, useState } from 'react';
import {
  Check,
  ChevronDown,
  Crown,
  Loader2,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import {
  getPlansByInterval,
  type BillingInterval,
  type PaidPlanId,
  type PaidPlanTier,
  type PlanId,
  type SubscriptionPlan,
} from '@/config/credit-packages';
import { useT } from '@/hooks/useT';
import { useIsCapacitor } from '@/hooks/useIsWebView';
import { useLocaleStore } from '@/stores/locale-store';
import { interpolate } from '@/i18n';
import { savePendingCheckout } from '@/lib/pending-checkout';
import { FALLBACK_FX_RATES, type FxRates } from '@/lib/fx';

interface Props {
  currentPlanId?: PlanId;
  /** Optional upgrade target tier to emphasize (e.g. 'pro' for Lite users, 'max' for Pro users). */
  recommendedTier?: PaidPlanTier;
  fxRates?: FxRates;
}

const TIER_FEATURES: Record<PaidPlanTier, string[]> = {
  lite: [
    'billing.featLiteQuota',
    'billing.featAllFlagships',
    'billing.featReportsExport',
    'billing.featAgentApi',
  ],
  pro: [
    'billing.featProQuota',
    'billing.featAllFlagships',
    'billing.featDeepDebate',
    'billing.featReportsExport',
    'billing.featAgentApi',
  ],
  max: [
    'billing.featMaxQuota',
    'billing.featAllFlagships',
    'billing.featMaxConcurrency',
    'billing.featReportsExport',
    'billing.featAgentApi',
  ],
};

const TIER_META: Record<
  PaidPlanTier,
  {
    nameKey: string;
    taglineKey: string;
    quotaBadgeKey: string;
    ctaKey: string;
    icon: 'zap' | 'sparkles' | 'crown';
  }
> = {
  lite: {
    nameKey: 'billing.tierLite',
    taglineKey: 'billing.taglineLite',
    quotaBadgeKey: 'billing.quotaBadgeLite',
    ctaKey: 'billing.ctaLite',
    icon: 'zap',
  },
  pro: {
    nameKey: 'billing.tierPro',
    taglineKey: 'billing.taglinePro',
    quotaBadgeKey: 'billing.quotaBadgePro',
    ctaKey: 'billing.ctaPro',
    icon: 'sparkles',
  },
  max: {
    nameKey: 'billing.tierMax',
    taglineKey: 'billing.taglineMax',
    quotaBadgeKey: 'billing.quotaBadgeMax',
    ctaKey: 'billing.ctaMax',
    icon: 'crown',
  },
};

const MONTHLY_PRICE_BY_TIER: Record<PaidPlanTier, number> = {
  lite: 2.9,
  pro: 7.9,
  max: 16.9,
};

function formatUsd(val: number): string {
  return Number.isInteger(val) ? `$${val}` : `$${val.toFixed(2)}`;
}

export function BuyCreditsPanel({
  currentPlanId = 'free',
  recommendedTier,
  fxRates = FALLBACK_FX_RATES,
}: Props) {
  const t = useT();
  const isCapacitor = useIsCapacitor();
  const locale = useLocaleStore((s) => s.locale);
  const [interval, setInterval] = useState<BillingInterval>('monthly');
  const [loading, setLoading] = useState<PaidPlanId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openFaq, setOpenFaq] = useState<number | null>(null);

  const handleSubscribe = useCallback(
    async (plan: SubscriptionPlan) => {
      if (loading !== null) return;
      setError(null);
      setLoading(plan.id);
      try {
        const res = await fetch('/api/billing/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planId: plan.id, locale }),
        });
        const data = (await res.json()) as {
          url?: string;
          sessionId?: string;
          error?: string;
        };
        if (res.ok && data.url) {
          if (data.sessionId) {
            savePendingCheckout({
              sessionId: data.sessionId,
              packageId: plan.id,
              ts: Date.now(),
            });
          }
          window.location.assign(data.url);
          return;
        }
        setError(data.error || t('billing.checkoutError'));
        setLoading(null);
      } catch {
        setError(t('billing.networkError'));
        setLoading(null);
      }
    },
    [loading, locale, t]
  );

  if (isCapacitor) {
    return (
      <div className="space-y-2">
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
          {t('billing.buyCreditsTitle')}
        </h2>
        <p className="text-sm text-gray-500 dark:text-gray-400">
          {t('billing.purchaseNotAvailableInApp')}
        </p>
      </div>
    );
  }

  const plans = getPlansByInterval(interval);
  const localRate =
    locale === 'zh-CN' ? fxRates.CNY : locale === 'ja' ? fxRates.JPY : null;

  const formatLocal = (usd: number): string => {
    if (localRate === null) return '';
    const rounded = Math.round(usd * localRate);
    return locale === 'ja' ? rounded.toLocaleString('ja-JP') : String(rounded);
  };

  const faqItems = [
    { q: t('billing.faq1Q'), a: t('billing.faq1A') },
    { q: t('billing.faq2Q'), a: t('billing.faq2A') },
    { q: t('billing.faq3Q'), a: t('billing.faq3A') },
  ];

  return (
    <div className="space-y-6">
      {/* Header + Billing Interval Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-xl font-bold tracking-tight text-gray-900 dark:text-gray-50">
            {t('billing.buyCreditsTitle')}
          </h2>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {t('billing.plansSubtitle')}
          </p>
        </div>

        {/* Monthly / Yearly Segmented Toggle */}
        <div
          role="tablist"
          aria-label={t('billing.billingCycleLabel')}
          className="inline-flex self-start sm:self-auto items-center rounded-xl bg-gray-100 dark:bg-gray-800 p-1 border border-gray-200/80 dark:border-gray-700/80"
        >
          <button
            type="button"
            role="tab"
            aria-selected={interval === 'monthly'}
            onClick={() => setInterval('monthly')}
            className={`px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all ${
              interval === 'monthly'
                ? 'bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-50 shadow-sm'
                : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-200'
            }`}
          >
            {t('billing.toggleMonthly')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={interval === 'yearly'}
            onClick={() => setInterval('yearly')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all ${
              interval === 'yearly'
                ? 'bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-50 shadow-sm'
                : 'text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-200'
            }`}
          >
            <span>{t('billing.toggleYearly')}</span>
            <span className="px-1.5 py-0.5 rounded-md text-[10px] font-bold bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300">
              {t('billing.saveUpTo58')}
            </span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* 3-Column Tier Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-1">
        {plans.map((plan) => {
          const meta = TIER_META[plan.tier];
          const isCurrent = currentPlanId === plan.id;
          const isRecommendedUpgrade = Boolean(
            recommendedTier && plan.tier === recommendedTier && !isCurrent
          );
          const isHighlighted = isRecommendedUpgrade || (!recommendedTier && Boolean(plan.popular));
          const isYearly = plan.interval === 'yearly';
          const monthlyBase = MONTHLY_PRICE_BY_TIER[plan.tier];

          return (
            <div
              key={plan.id}
              className={`relative rounded-2xl p-5 flex flex-col transition-all ${
                isHighlighted
                  ? 'border-2 border-blue-500 dark:border-blue-400 bg-gradient-to-b from-blue-50/70 via-white to-white dark:from-blue-950/40 dark:via-gray-900 dark:to-gray-900 shadow-lg shadow-blue-500/10'
                  : 'border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 hover:border-gray-300 dark:hover:border-gray-700'
              }`}
            >
              {isHighlighted && (
                <span className="absolute -top-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1 text-[11px] font-semibold bg-gradient-to-r from-blue-600 to-indigo-600 text-white px-3 py-0.5 rounded-full shadow-sm whitespace-nowrap">
                  <Sparkles className="w-3 h-3" />
                  {isRecommendedUpgrade
                    ? t('billing.recommendedUpgradeBadge')
                    : t('billing.popular')}
                </span>
              )}

              {/* Plan Title & Tagline */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {meta.icon === 'zap' && <Zap className="w-4 h-4 text-sky-500" />}
                  {meta.icon === 'sparkles' && <Sparkles className="w-4 h-4 text-blue-600 dark:text-blue-400" />}
                  {meta.icon === 'crown' && <Crown className="w-4 h-4 text-violet-500" />}
                  <h3 className="text-base font-bold text-gray-900 dark:text-gray-50">
                    {t(meta.nameKey)}
                  </h3>
                </div>
                {plan.savePct && (
                  <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-800/60">
                    {interpolate(t('billing.savePctBadge'), { pct: plan.savePct })}
                  </span>
                )}
              </div>

              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400 min-h-[2rem]">
                {t(meta.taglineKey)}
              </p>

              {/* Price Anchor */}
              <div className="mt-4 pb-4 border-b border-gray-100 dark:border-gray-800">
                <div className="flex items-baseline gap-1.5">
                  <span className="text-3xl font-extrabold tracking-tight tabular-nums text-gray-900 dark:text-gray-50">
                    {formatUsd(plan.monthlyEquivUsd)}
                  </span>
                  <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
                    {t('billing.perMonthUnit')}
                  </span>
                  {isYearly && (
                    <span className="ml-1 text-xs line-through text-gray-400 dark:text-gray-500 tabular-nums">
                      {formatUsd(monthlyBase)}
                    </span>
                  )}
                </div>

                <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
                  {isYearly
                    ? localRate !== null
                      ? interpolate(t('billing.yearlyPriceSubLocal'), {
                          moLocal: formatLocal(plan.monthlyEquivUsd),
                          totalUsd: formatUsd(plan.priceUsd),
                          totalLocal: formatLocal(plan.priceUsd),
                        })
                      : interpolate(t('billing.yearlyPriceSub'), {
                          totalUsd: formatUsd(plan.priceUsd),
                        })
                    : localRate !== null
                      ? interpolate(t('billing.monthlyPriceSubLocal'), {
                          totalLocal: formatLocal(plan.priceUsd),
                        })
                      : t('billing.monthlyPriceSub')}
                </p>
              </div>

              {/* Relative Quota Pill */}
              <div className="mt-4">
                <div
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold ${
                    plan.tier === 'pro'
                      ? 'bg-blue-100/80 dark:bg-blue-900/40 text-blue-800 dark:text-blue-200'
                      : plan.tier === 'max'
                        ? 'bg-violet-100/80 dark:bg-violet-900/40 text-violet-800 dark:text-violet-200'
                        : 'bg-sky-50 dark:bg-sky-900/30 text-sky-800 dark:text-sky-200'
                  }`}
                >
                  <span>{t(meta.quotaBadgeKey)}</span>
                  {isYearly && (
                    <span className="opacity-75 font-normal">
                      · {t('billing.monthlyRefreshTag')}
                    </span>
                  )}
                </div>
              </div>

              {/* Benefit Checklist */}
              <ul className="mt-4 space-y-2.5 flex-1">
                {TIER_FEATURES[plan.tier].map((featKey) => (
                  <li
                    key={featKey}
                    className="flex items-start gap-2 text-xs leading-relaxed text-gray-700 dark:text-gray-300"
                  >
                    <Check
                      className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                        plan.tier === 'pro'
                          ? 'text-blue-600 dark:text-blue-400'
                          : plan.tier === 'max'
                            ? 'text-violet-600 dark:text-violet-400'
                            : 'text-emerald-600 dark:text-emerald-400'
                      }`}
                    />
                    <span>{t(featKey)}</span>
                  </li>
                ))}
              </ul>

              {/* CTA */}
              <div className="mt-6">
                <button
                  type="button"
                  onClick={() => handleSubscribe(plan)}
                  disabled={loading !== null}
                  className={`w-full py-2.5 px-4 rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 transition-all disabled:opacity-50 ${
                    isHighlighted
                      ? 'bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white shadow-sm'
                      : 'bg-gray-900 hover:bg-gray-800 dark:bg-gray-100 dark:hover:bg-white text-white dark:text-gray-900'
                  }`}
                >
                  {loading === plan.id && <Loader2 className="w-4 h-4 animate-spin" />}
                  {isCurrent
                    ? t('billing.ctaRenew')
                    : isRecommendedUpgrade
                      ? interpolate(t('billing.ctaUpgradeTo'), { tier: t(meta.nameKey) })
                      : t(meta.ctaKey)}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Payment Methods & Trust Strip */}
      <div className="rounded-xl border border-gray-200/80 dark:border-gray-800 bg-gray-50/80 dark:bg-gray-800/40 px-4 py-3.5 space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold text-gray-800 dark:text-gray-200">
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            {t('billing.trustStripeTitle')}
          </span>
          <span className="text-gray-300 dark:text-gray-600">|</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {(['billing.payBadgeAlipay', 'billing.payBadgeWechat', 'billing.payBadgeApplePay', 'billing.payBadgeCards'] as const).map((key) => (
              <span
                key={key}
                className="px-2 py-0.5 rounded-md bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-[11px] font-medium text-gray-700 dark:text-gray-300"
              >
                {t(key)}
              </span>
            ))}
          </div>
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
          {t('billing.trustStripeBody')}
        </p>
      </div>

      {/* Concise FAQ Accordion */}
      <div className="rounded-xl border border-gray-200/80 dark:border-gray-800 divide-y divide-gray-100 dark:divide-gray-800 overflow-hidden">
        {faqItems.map((item, idx) => {
          const isOpen = openFaq === idx;
          return (
            <div key={idx} className="bg-white dark:bg-gray-900">
              <button
                type="button"
                onClick={() => setOpenFaq(isOpen ? null : idx)}
                className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left text-xs sm:text-sm font-medium text-gray-800 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors"
              >
                <span>{item.q}</span>
                <ChevronDown
                  className={`w-4 h-4 shrink-0 text-gray-400 transition-transform duration-200 ${
                    isOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
              {isOpen && (
                <div className="px-4 pb-3.5 text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                  {item.a}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

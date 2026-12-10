'use client';

import { useCallback, useState } from 'react';
import { CREDIT_PACKAGES, totalCredits } from '@/config/credit-packages';
import { AlertTriangle, X, Zap, Gift } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { useIsCapacitor } from '@/hooks/useIsWebView';
import { useLocaleStore } from '@/stores/locale-store';
import { interpolate } from '@/i18n';
import {
  dismissPayNotice,
  savePendingCheckout,
} from '@/lib/pending-checkout';

interface Props {
  /** Read server-side from the dismissal cookie so SSR and hydration agree. */
  payNoticeDismissed?: boolean;
}

export function BuyCreditsPanel({ payNoticeDismissed = false }: Props) {
  const t = useT();
  const isCapacitor = useIsCapacitor();
  const locale = useLocaleStore((s) => s.locale);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noticeDismissed, setNoticeDismissed] = useState(payNoticeDismissed);

  const handleBuy = useCallback(
    async (packageId: string) => {
      if (loading !== null) return;
      setError(null);
      setLoading(packageId);
      try {
        const res = await fetch('/api/billing/checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ packageId, locale }),
        });
        const data = (await res.json()) as { url?: string; sessionId?: string; error?: string };
        if (res.ok && data.url) {
          // Remember the session so /account can detect a decline and guide the user.
          if (data.sessionId) {
            savePendingCheckout({ sessionId: data.sessionId, packageId, ts: Date.now() });
          }
          window.location.assign(data.url);
          return;
        }
        setError(data.error || 'Unable to start checkout. Please try again.');
        setLoading(null);
      } catch {
        setError('Network error. Please try again.');
        setLoading(null);
      }
    },
    [loading, locale]
  );

  if (isCapacitor) {
    return (
      <div className="space-y-3">
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">{t('billing.buyCreditsTitle')}</h2>
        <p className="text-sm text-gray-500 dark:text-gray-400">
          {t('billing.purchaseNotAvailableInApp')}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">{t('billing.buyCreditsTitle')}</h2>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        {t('billing.exchangeRate')}
      </p>

      {/* Pre-checkout tip for cross-border Alipay / WeChat Pay declines —
          mainland-card issue only, so it targets the Chinese locale */}
      {locale === 'zh-CN' && !noticeDismissed && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 p-3">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div className="flex-1 min-w-0 text-xs leading-relaxed text-amber-900 dark:text-amber-200">
            <p className="font-semibold mb-0.5">{t('billing.payNoticeTitle')}</p>
            <p>{t('billing.payNoticeBody')}</p>
          </div>
          <button
            onClick={() => {
              dismissPayNotice();
              setNoticeDismissed(true);
            }}
            className="shrink-0 p-0.5 rounded text-amber-700/70 dark:text-amber-300/70 hover:bg-amber-100 dark:hover:bg-amber-900/50 transition-colors"
            aria-label={t('billing.payNoticeDismiss')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {CREDIT_PACKAGES.map((pkg) => (
          <div
            key={pkg.id}
            className={`relative rounded-xl border p-4 flex flex-col gap-2 ${
              pkg.popular
                ? 'border-blue-500 bg-blue-50 dark:bg-blue-950'
                : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800'
            }`}
          >
            {pkg.popular && (
              <span className="absolute -top-2.5 left-1/2 -translate-x-1/2 text-xs font-medium bg-blue-500 text-white px-2 py-0.5 rounded-full">
                {t('billing.popular')}
              </span>
            )}
            <div className="flex items-center gap-1.5">
              <Zap className="w-4 h-4 text-yellow-500" />
              <span className="font-semibold text-gray-900 dark:text-gray-100">{pkg.name}</span>
            </div>

            {/* Total credits (large) */}
            <div className="text-2xl font-bold text-gray-900 dark:text-gray-100">
              {totalCredits(pkg).toLocaleString()}
              <span className="text-sm font-normal text-gray-500 dark:text-gray-400 ml-1">{t('billing.creditsUnit')}</span>
            </div>

            {/* Base + bonus breakdown */}
            <div className="space-y-0.5">
              <div className="text-xs text-gray-500 dark:text-gray-400">
                {pkg.baseCredits.toLocaleString()} {t('billing.base')}
              </div>
              <div className="flex items-center gap-1 text-xs text-green-600 dark:text-green-400 font-medium">
                <Gift className="w-3 h-3" />
                {interpolate(t('billing.bonusExtra'), {
                  n: pkg.bonusCredits.toLocaleString(),
                  pct: Math.round(pkg.bonusCredits / pkg.baseCredits * 100),
                })}
              </div>
            </div>

            <button
              onClick={() => handleBuy(pkg.id)}
              disabled={loading !== null}
              className="mt-auto w-full py-2 px-3 rounded-lg text-sm font-medium bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white transition-colors"
            >
              {loading === pkg.id ? '...' : `$${pkg.priceUsd}`}
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

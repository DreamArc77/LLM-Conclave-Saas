'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, X } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { useLocaleStore } from '@/stores/locale-store';
import { interpolate } from '@/i18n';
import {
  clearPendingCheckout,
  readPendingCheckout,
  savePendingCheckout,
} from '@/lib/pending-checkout';

interface StatusResponse {
  id: string;
  status: 'open' | 'complete' | 'expired';
  paymentStatus: 'paid' | 'unpaid' | 'no_payment_required';
  amountTotal: number | null;
  currency: string | null;
  planId: string | null;
  packageId: string | null;
  paymentMethodType: string | null;
  sessionUrl: string | null;
  paymentError: {
    message: string | null;
    code: string | null;
    declineCode: string | null;
    type: string | null;
  } | null;
}

type Phase = 'idle' | 'checking' | 'issue' | 'paid';

const METHOD_LABEL_KEY: Record<string, string> = {
  alipay: 'billing.methodAlipay',
  wechat_pay: 'billing.methodWechat',
  card: 'billing.methodCard',
};

/**
 * Detects an incomplete or declined Stripe Checkout Session when returning to
 * /account and lets the user resume the existing multi-method session cleanly
 * without creating duplicate abandoned sessions.
 */
export function PaymentRecoveryBanner() {
  const t = useT();
  const locale = useLocaleStore((s) => s.locale);
  const [phase, setPhase] = useState<Phase>('idle');
  const [info, setInfo] = useState<StatusResponse | null>(null);
  const [starting, setStarting] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    let cancelled = false;

    const params = new URLSearchParams(window.location.search);
    const urlSessionId = params.get('session_id');
    const pending = readPendingCheckout();
    const sessionId = urlSessionId || pending?.sessionId;

    // Strip the one-shot params so a refresh doesn't replay the flow.
    if (urlSessionId || params.has('payment')) {
      window.history.replaceState({}, '', window.location.pathname);
    }

    if (!sessionId) return;

    // Only surface a spinner if the lookup is slow — avoids a flash on fast responses.
    const spinner = window.setTimeout(() => {
      if (!cancelled) setPhase('checking');
    }, 250);

    fetch(`/api/billing/checkout-status?session_id=${encodeURIComponent(sessionId)}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('bad status'))))
      .then((data: StatusResponse & { error?: string }) => {
        if (cancelled) return;
        if (!data || typeof data.error === 'string') {
          setPhase('idle');
          return;
        }
        if (data.paymentStatus === 'paid') {
          clearPendingCheckout();
          setPhase('paid');
          window.dispatchEvent(new Event('credits-changed'));
          return;
        }
        setInfo(data);
        setPhase('issue');
      })
      .catch(() => {
        if (!cancelled) setPhase('idle');
      })
      .finally(() => {
        window.clearTimeout(spinner);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(spinner);
    };
  }, []);

  const resumeCheckout = useCallback(async () => {
    const planId = info?.planId || info?.packageId || readPendingCheckout()?.packageId;
    setStarting(true);

    // Reuse the open Checkout Session directly when still active.
    if (info?.status === 'open' && info.sessionUrl) {
      if (planId) {
        savePendingCheckout({ sessionId: info.id, packageId: planId, ts: Date.now() });
      }
      window.location.assign(info.sessionUrl);
      return;
    }

    if (!planId) {
      setStarting(false);
      return;
    }

    try {
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId, locale }),
      });
      const data = (await res.json()) as { url?: string; sessionId?: string };
      if (res.ok && data.url) {
        if (data.sessionId) {
          savePendingCheckout({ sessionId: data.sessionId, packageId: planId, ts: Date.now() });
        }
        window.location.assign(data.url);
        return;
      }
      setStarting(false);
    } catch {
      setStarting(false);
    }
  }, [info, locale]);

  if (dismissed || phase === 'idle') return null;

  if (phase === 'checking') {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-4 py-3 text-sm text-gray-500 dark:text-gray-400">
        <Loader2 className="w-4 h-4 animate-spin" />
        {t('billing.recoverChecking')}
      </div>
    );
  }

  if (phase === 'paid') {
    return (
      <div className="flex items-start gap-3 rounded-xl border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3">
        <CheckCircle2 className="w-5 h-5 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
        <div className="flex-1 text-sm text-emerald-900 dark:text-emerald-100">
          <p className="font-semibold">{t('billing.paymentSuccessTitle')}</p>
          <p className="mt-0.5 text-emerald-800/90 dark:text-emerald-200/90">
            {t('billing.paymentSuccessBody')}
          </p>
        </div>
        <button
          onClick={() => setDismissed(true)}
          className="p-1 rounded text-emerald-700/70 dark:text-emerald-300/70 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 transition-colors"
          aria-label={t('billing.recoverDismiss')}
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    );
  }

  // --- Failed / abandoned ---
  const failed = Boolean(info?.paymentError);
  const rawReason =
    info?.paymentError?.message ||
    info?.paymentError?.declineCode ||
    info?.paymentError?.code ||
    info?.paymentError?.type ||
    '';
  const methodKey = info?.paymentMethodType ? METHOD_LABEL_KEY[info.paymentMethodType] : undefined;
  const methodLabel = methodKey ? t(methodKey) : (info?.paymentMethodType ?? '');
  const canResume = Boolean(info?.status === 'open' && info.sessionUrl);

  return (
    <div
      className={`rounded-xl border px-4 py-4 ${
        failed
          ? 'border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40'
          : 'border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40'
      }`}
    >
      <div className="flex items-start gap-3">
        <AlertTriangle
          className={`w-5 h-5 shrink-0 mt-0.5 ${
            failed ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400'
          }`}
        />
        <div className="flex-1 min-w-0">
          <p
            className={`text-sm font-semibold ${
              failed ? 'text-red-900 dark:text-red-100' : 'text-amber-900 dark:text-amber-100'
            }`}
          >
            {failed ? t('billing.recoverTitleFailed') : t('billing.recoverTitleUnfinished')}
          </p>

          <p
            className={`mt-1 text-sm leading-relaxed ${
              failed ? 'text-red-800/90 dark:text-red-200/90' : 'text-amber-800/90 dark:text-amber-200/90'
            }`}
          >
            {failed
              ? interpolate(t('billing.recoverBodyFailed'), { reason: rawReason || '—' })
              : t('billing.recoverBodyUnfinished')}
          </p>

          {methodLabel && (
            <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
              {interpolate(t('billing.recoverMethodHint'), { method: methodLabel })}
            </p>
          )}

          {failed && (
            <p className="mt-2 text-xs leading-relaxed text-gray-700 dark:text-gray-300">
              {t('billing.recoverReasonHint')}
            </p>
          )}

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              onClick={resumeCheckout}
              disabled={starting}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white transition-colors"
            >
              {starting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              {canResume ? t('billing.recoverCtaResume') : t('billing.recoverCtaRetry')}
            </button>
          </div>
        </div>

        <button
          onClick={() => {
            clearPendingCheckout();
            setDismissed(true);
          }}
          className="p-1 rounded text-gray-500 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
          aria-label={t('billing.recoverDismiss')}
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

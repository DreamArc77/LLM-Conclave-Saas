'use client';

import { useEffect, useState, useCallback } from 'react';
import { useT } from '@/hooks/useT';
import type { PlanTier } from '@/config/credit-packages';

interface CreditBalanceProps {
  compact?: boolean;
  /** Optional static preview override (used only in local dev preview). */
  previewData?: { usagePercent: number; planTier: PlanTier };
}

interface PlanMeterData {
  usagePercent: number;
  planTier: PlanTier;
}

const TIER_LABEL_KEY: Record<PlanTier, string> = {
  free: 'billing.tierFree',
  lite: 'billing.tierLite',
  pro: 'billing.tierPro',
  max: 'billing.tierMax',
};

function getRingColors(pct: number): { stroke: string; text: string; pill: string } {
  if (pct <= 10) {
    return {
      stroke: 'stroke-red-500',
      text: 'text-red-600 dark:text-red-400',
      pill: 'bg-red-50/90 dark:bg-red-950/40 border-red-200/80 dark:border-red-800/60',
    };
  }
  if (pct <= 30) {
    return {
      stroke: 'stroke-amber-500',
      text: 'text-amber-600 dark:text-amber-400',
      pill: 'bg-amber-50/90 dark:bg-amber-950/40 border-amber-200/80 dark:border-amber-800/60',
    };
  }
  return {
    stroke: 'stroke-blue-600 dark:stroke-blue-400',
    text: 'text-gray-700 dark:text-gray-200',
    pill: 'bg-gray-100/90 dark:bg-gray-800/80 border-gray-200/90 dark:border-gray-700/80',
  };
}

function UsageRing({ pct, strokeClass }: { pct: number; strokeClass: string }) {
  const r = 6;
  const circumference = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, pct));
  const dashOffset = circumference * (1 - clamped / 100);

  return (
    <svg
      className="w-4 h-4 -rotate-90 shrink-0"
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        strokeWidth="2.2"
        className="stroke-black/10 dark:stroke-white/15"
      />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        className={`transition-all duration-300 ${strokeClass}`}
      />
    </svg>
  );
}

export function CreditBalance({ compact, previewData }: CreditBalanceProps) {
  const t = useT();
  const [fetched, setFetched] = useState<PlanMeterData | null>(null);

  const refresh = useCallback(() => {
    if (previewData) return;
    fetch('/api/credits/balance')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && typeof d.usagePercent === 'number') {
          setFetched({
            usagePercent: d.usagePercent,
            planTier: (d.planTier as PlanTier) ?? 'free',
          });
        }
      })
      .catch(() => {});
  }, [previewData]);

  useEffect(() => {
    if (previewData) return;
    refresh();
    window.addEventListener('credits-changed', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('credits-changed', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [previewData, refresh]);

  const data = previewData ?? fetched;
  if (!data) return null;

  const colors = getRingColors(data.usagePercent);
  const tierLabel = t(TIER_LABEL_KEY[data.planTier]);

  if (compact) {
    return (
      <span className={`inline-flex items-center gap-1 font-medium tabular-nums ${colors.text}`}>
        <UsageRing pct={data.usagePercent} strokeClass={colors.stroke} />
        <span>{data.usagePercent}%</span>
      </span>
    );
  }

  return (
    <div
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${colors.pill} ${colors.text}`}
      title={`${tierLabel} · ${data.usagePercent}%`}
    >
      <UsageRing pct={data.usagePercent} strokeClass={colors.stroke} />
      <span className="font-semibold">{tierLabel}</span>
      <span className="text-gray-400 dark:text-gray-500">·</span>
      <span className="tabular-nums font-medium">{data.usagePercent}%</span>
    </div>
  );
}

'use client';

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { CheckCircle2, RefreshCw } from 'lucide-react';
import { useT } from '@/hooks/useT';

interface BillingEvent {
  id: string;
  type: 'purchase' | 'cycle_refresh';
  description: string | null;
  created_at: string;
}

interface TransactionHistoryProps {
  limit?: number;
}

function formatEventLabel(
  event: BillingEvent,
  t: (key: string) => string
): string {
  const desc = (event.description ?? '').toLowerCase();
  if (event.type === 'cycle_refresh') {
    return t('billing.txCycleRefresh');
  }
  if (desc.includes('renewal')) {
    return t('billing.txSubscriptionRenewal');
  }
  if (desc.includes('max') && desc.includes('yearly')) return t('billing.txMaxYearly');
  if (desc.includes('max')) return t('billing.txMaxMonthly');
  if (desc.includes('pro') && desc.includes('yearly')) return t('billing.txProYearly');
  if (desc.includes('pro')) return t('billing.txProMonthly');
  if (desc.includes('lite') && desc.includes('yearly')) return t('billing.txLiteYearly');
  if (desc.includes('lite')) return t('billing.txLiteMonthly');
  return t('billing.txPlanPurchase');
}

export function TransactionHistory({ limit = 20 }: TransactionHistoryProps) {
  const t = useT();
  const [events, setEvents] = useState<BillingEvent[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();
        if (!active) return;
        if (!user) {
          setLoading(false);
          return;
        }
        const { data } = await supabase
          .from('credit_transactions')
          .select('id, type, description, created_at')
          .eq('user_id', user.id)
          .in('type', ['purchase', 'cycle_refresh'])
          .order('created_at', { ascending: false })
          .limit(limit);
        if (active && data) setEvents(data as BillingEvent[]);
      } catch {
        // Supabase env vars may be absent in local UI preview mode.
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [limit]);

  if (loading) {
    return (
      <>
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 mb-4">
          {t('account.transactionHistory')}
        </h2>
        <div className="text-xs text-gray-400">{t('billing.txLoading')}</div>
      </>
    );
  }

  if (events.length === 0) {
    return (
      <>
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 mb-4">
          {t('account.transactionHistory')}
        </h2>
        <div className="text-xs text-gray-400">{t('billing.txNone')}</div>
      </>
    );
  }

  return (
    <div className="space-y-2">
      <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100 mb-4">
        {t('account.transactionHistory')}
      </h2>
      {events.map((ev) => (
        <div
          key={ev.id}
          className="flex items-center justify-between text-sm py-2.5 border-b border-gray-100 dark:border-gray-700 last:border-0"
        >
          <div className="flex items-center gap-2.5">
            {ev.type === 'cycle_refresh' ? (
              <RefreshCw className="w-4 h-4 text-blue-500 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
            )}
            <span className="text-gray-800 dark:text-gray-200 font-medium">
              {formatEventLabel(ev, t)}
            </span>
          </div>
          <span className="text-xs text-gray-400 tabular-nums">
            {new Date(ev.created_at).toLocaleDateString()}
          </span>
        </div>
      ))}
    </div>
  );
}

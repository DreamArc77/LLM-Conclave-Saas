import Link from 'next/link';
import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { createServerClient, createAdminClient } from '@/lib/supabase/server';
import { syncUserPlanState, type UserPlanState } from '@/lib/credits/plan';
import type { PaidPlanTier } from '@/config/credit-packages';
import { getLiveFxRates } from '@/lib/fx';
import { BuyCreditsPanel } from '@/components/billing/BuyCreditsPanel';
import { TransactionHistory } from '@/components/billing/TransactionHistory';
import { ApiKeyPanel } from '@/components/billing/ApiKeyPanel';
import { SignOutButton } from '@/components/auth/SignOutButton';
import { AccountHeader } from '@/components/account/AccountHeader';
import { CreditsCard } from '@/components/account/CreditsCard';
import { CreditBalance } from '@/components/billing/CreditBalance';
import { PaymentRecoveryBanner } from '@/components/billing/PaymentRecoveryBanner';

interface AccountPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

function buildDevPreviewState(mode: string | undefined): UserPlanState {
  const in30Days = new Date(Date.now() + 30 * 86400_000).toISOString();
  const in335Days = new Date(Date.now() + 335 * 86400_000).toISOString();
  const in12Days = new Date(Date.now() + 12 * 86400_000).toISOString();

  switch (mode) {
    case 'lite':
      return {
        balance: 2050,
        quotaTotal: 2500,
        usagePercent: 82,
        planId: 'lite_monthly',
        planTier: 'lite',
        isYearly: false,
        planActive: true,
        planExpiresAt: in30Days,
        cycleResetsAt: null,
        unlocked: true,
        subscriptionId: null,
        subscriptionStatus: null,
        cancelAtPeriodEnd: false,
        autoRenew: false,
      };
    case 'pro':
      return {
        balance: 7400,
        quotaTotal: 10000,
        usagePercent: 74,
        planId: 'pro_yearly',
        planTier: 'pro',
        isYearly: true,
        planActive: true,
        planExpiresAt: in335Days,
        cycleResetsAt: in12Days,
        unlocked: true,
        subscriptionId: 'sub_preview_pro',
        subscriptionStatus: 'trialing',
        cancelAtPeriodEnd: false,
        autoRenew: true,
      };
    case 'max':
      return {
        balance: 6300,
        quotaTotal: 35000,
        usagePercent: 18,
        planId: 'max_yearly',
        planTier: 'max',
        isYearly: true,
        planActive: true,
        planExpiresAt: in335Days,
        cycleResetsAt: in12Days,
        unlocked: true,
        subscriptionId: 'sub_preview_max',
        subscriptionStatus: 'active',
        cancelAtPeriodEnd: true,
        autoRenew: false,
      };
    default:
      return {
        balance: 306,
        quotaTotal: 450,
        usagePercent: 68,
        planId: 'free',
        planTier: 'free',
        isYearly: false,
        planActive: false,
        planExpiresAt: null,
        cycleResetsAt: null,
        unlocked: false,
        subscriptionId: null,
        subscriptionStatus: null,
        cancelAtPeriodEnd: false,
        autoRenew: false,
      };
  }
}

export default async function AccountPage({ searchParams }: AccountPageProps) {
  const isDevPreview =
    process.env.NODE_ENV === 'development' && !process.env.NEXT_PUBLIC_SUPABASE_URL;

  const cookieStore = await cookies();
  const isCapacitor = cookieStore.get('capacitor')?.value != null;
  const fxRates = await getLiveFxRates();

  const sp = (await searchParams) ?? {};
  const rawUpgrade = Array.isArray(sp.upgrade) ? sp.upgrade[0] : sp.upgrade;

  let email = 'preview@llmconclave.com';
  let planState: UserPlanState;
  let previewMode = 'free';

  if (isDevPreview) {
    const rawPreview = Array.isArray(sp.preview) ? sp.preview[0] : sp.preview;
    previewMode = rawPreview || 'free';
    planState = buildDevPreviewState(previewMode);
  } else {
    const supabase = await createServerClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      redirect('/auth/signin');
    }

    email = user.email ?? '';
    const admin = createAdminClient();
    planState = await syncUserPlanState(user.id, admin);
  }

  const explicitUpgradeTier: PaidPlanTier | undefined =
    rawUpgrade === 'lite' || rawUpgrade === 'pro' || rawUpgrade === 'max'
      ? rawUpgrade
      : undefined;
  const recommendedTier: PaidPlanTier | undefined =
    explicitUpgradeTier ??
    (planState.planTier === 'lite'
      ? 'pro'
      : planState.planTier === 'pro'
        ? 'max'
        : undefined);

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 px-4 py-8">
      <div className="max-w-4xl mx-auto space-y-6">
        {isDevPreview && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-blue-400 bg-blue-50/80 dark:bg-blue-950/30 px-4 py-2.5 text-xs text-blue-800 dark:text-blue-200">
            <div className="flex items-center gap-3">
              <span className="font-medium">本地预览</span>
              <div className="flex items-center gap-1.5">
                {(
                  [
                    ['free', 'Free 68%'],
                    ['lite', 'Lite 82%'],
                    ['pro', 'Pro 74%'],
                    ['max', 'Max 18%'],
                  ] as const
                ).map(([key, label]) => (
                  <Link
                    key={key}
                    href={`/account?preview=${key}`}
                    className={`px-2 py-0.5 rounded-md font-medium transition-colors ${
                      previewMode === key
                        ? 'bg-blue-600 text-white'
                        : 'bg-white/80 dark:bg-gray-800 hover:bg-white dark:hover:bg-gray-700'
                    }`}
                  >
                    {label}
                  </Link>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] opacity-75">顶栏样式：</span>
              <CreditBalance
                previewData={{
                  usagePercent: planState.usagePercent,
                  planTier: planState.planTier,
                }}
              />
            </div>
          </div>
        )}

        {/* Payment failure / abandonment recovery — shown first so it can't be missed */}
        <PaymentRecoveryBanner />

        <AccountHeader email={email} />

        {/* Current plan & remaining usage meter */}
        <div className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-800 p-5 sm:p-6 shadow-sm">
          <CreditsCard
            usagePercent={planState.usagePercent}
            planTier={planState.planTier}
            isYearly={planState.isYearly}
            planExpiresAt={planState.planExpiresAt}
            cycleResetsAt={planState.cycleResetsAt}
            hasSubscription={Boolean(planState.subscriptionId)}
            autoRenew={planState.autoRenew}
            subscriptionStatus={planState.subscriptionStatus}
            cancelAtPeriodEnd={planState.cancelAtPeriodEnd}
            isDevPreview={isDevPreview}
          />
        </div>

        {/* Subscription plans (Monthly / Yearly one-time passes) */}
        <div
          id="plans"
          className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-800 p-5 sm:p-7 shadow-sm"
        >
          <BuyCreditsPanel
            currentPlanId={planState.planId}
            recommendedTier={recommendedTier}
            fxRates={fxRates}
          />
        </div>

        {/* Agent API Key — hidden on Capacitor and dev preview without Supabase */}
        {!isCapacitor && !isDevPreview && (
          <div className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-800 p-5 sm:p-6 shadow-sm">
            <ApiKeyPanel />
          </div>
        )}

        {/* Subscription & billing history */}
        <div className="bg-white dark:bg-gray-900 rounded-2xl border border-gray-200 dark:border-gray-800 p-5 sm:p-6 shadow-sm">
          <TransactionHistory limit={isCapacitor ? 5 : 20} />
        </div>

        {/* Sign out */}
        {!isDevPreview && (
          <div className={isCapacitor ? 'pt-6' : 'border-t border-gray-200 dark:border-gray-800 pt-6 pb-4'}>
            <SignOutButton fullWidth={isCapacitor} />
          </div>
        )}
      </div>
    </div>
  );
}

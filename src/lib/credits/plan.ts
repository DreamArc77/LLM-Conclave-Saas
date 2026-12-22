import type { SupabaseClient } from '@supabase/supabase-js';
import {
  WELCOME_CREDITS,
  getPlanTier,
  isYearlyPlan,
  type PlanId,
  type PlanTier,
} from '@/config/credit-packages';
import { addCreditsAtomic, addWelcomeCredits } from '@/lib/credits/deduct';

export interface UserPlanState {
  balance: number;
  quotaTotal: number;
  usagePercent: number;
  planId: PlanId;
  planTier: PlanTier;
  isYearly: boolean;
  planActive: boolean;
  planExpiresAt: string | null;
  cycleResetsAt: string | null;
  /** True when user may run flagship (non-freeTier) preset models. */
  unlocked: boolean;
  /** Active auto-renewing Stripe Subscription ID (null for one-time / free users). */
  subscriptionId: string | null;
  /** Latest known Stripe Subscription status (e.g. 'trialing', 'active', 'past_due', 'canceled'). */
  subscriptionStatus: string | null;
  /** True when the user scheduled cancellation at period end in Stripe Billing Portal. */
  cancelAtPeriodEnd: boolean;
  /** True when this plan will automatically renew on the next billing date. */
  autoRenew: boolean;
}

interface PlanRow {
  balance: number | null;
  plan_id?: string | null;
  quota_total?: number | null;
  cycle_credits?: number | null;
  plan_expires_at?: string | null;
  cycle_resets_at?: string | null;
  stripe_subscription_id?: string | null;
  stripe_subscription_status?: string | null;
  cancel_at_period_end?: boolean | null;
}

const CYCLE_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * 24-hour grace buffer for active auto-renewing subscriptions so Stripe's normal
 * ~1-hour invoice finalization & charge window never falsely downgrades a paying
 * subscriber to Free before `invoice.paid` arrives.
 */
export const AUTO_RENEW_GRACE_MS = 24 * 60 * 60 * 1000;

const PLAN_COLUMNS =
  'balance, plan_id, quota_total, cycle_credits, plan_expires_at, cycle_resets_at, stripe_subscription_id, stripe_subscription_status, cancel_at_period_end';

const PLAN_COLUMNS_PRE_SUB =
  'balance, plan_id, quota_total, cycle_credits, plan_expires_at, cycle_resets_at';

function isMissingColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    /column .* does not exist/i.test(error.message ?? '')
  );
}

function isMissingFunctionError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === 'PGRST202' ||
    error.code === '42883' ||
    /function .* does not exist/i.test(error.message ?? '')
  );
}

function normalizePlanId(raw: string | null | undefined): PlanId {
  switch (raw) {
    case 'lite_monthly':
    case 'lite_yearly':
    case 'pro_monthly':
    case 'pro_yearly':
    case 'max_monthly':
    case 'max_yearly':
      return raw;
    default:
      return 'free';
  }
}

export function isActiveAutoRenew(params: {
  subscriptionId: string | null;
  subscriptionStatus: string | null;
  cancelAtPeriodEnd: boolean;
}): boolean {
  return Boolean(
    params.subscriptionId &&
      (params.subscriptionStatus === 'active' || params.subscriptionStatus === 'trialing') &&
      !params.cancelAtPeriodEnd
  );
}

/**
 * Pure helper to determine whether a plan row should be lazily expired at `nowMs`.
 * Active auto-renewing subscriptions receive a 24h renewal grace window.
 */
export function shouldLazilyExpirePlan(params: {
  planId: PlanId;
  expiresMs: number | null;
  autoRenew: boolean;
  nowMs: number;
}): boolean {
  if (params.planId === 'free') return false;
  if (params.expiresMs === null || !Number.isFinite(params.expiresMs)) return false;
  const effectiveCutoff = params.autoRenew
    ? params.expiresMs + AUTO_RENEW_GRACE_MS
    : params.expiresMs;
  return effectiveCutoff <= params.nowMs;
}

/**
 * Converts internal credit balance + quota capacity into a clean 0-100 integer
 * percentage for the user-facing usage meter.
 *
 * Non-zero balances clamp to at least 1% so users never see "0%" while they can
 * still run a lightweight turn.
 */
export function computeUsagePercent(balance: number, quotaTotal: number): number {
  if (!Number.isFinite(balance) || balance <= 0) return 0;
  const denom = Number.isFinite(quotaTotal) && quotaTotal > 0 ? quotaTotal : WELCOME_CREDITS;
  const raw = Math.round((balance / denom) * 100);
  return Math.min(100, Math.max(1, raw));
}

function inferTierFromBalance(balance: number, hasPurchase: boolean): {
  planId: PlanId;
  quotaTotal: number;
} {
  if (!hasPurchase) {
    return { planId: 'free', quotaTotal: Math.max(balance, WELCOME_CREDITS) };
  }
  if (balance > 9000) return { planId: 'max_monthly', quotaTotal: Math.max(balance, 35_000) };
  if (balance > 2500) return { planId: 'pro_monthly', quotaTotal: Math.max(balance, 10_000) };
  if (balance > 0) return { planId: 'lite_monthly', quotaTotal: Math.max(balance, 2_500) };
  return { planId: 'free', quotaTotal: WELCOME_CREDITS };
}

/**
 * Reads and lazily reconciles a user's subscription pass & quota state:
 * - Seeds welcome quota if no row exists yet.
 * - Lazily expires passes past `plan_expires_at` (with 24h grace for active auto-renew).
 * - Lazily refreshes 30-day cycle quota for yearly passes when `cycle_resets_at <= now`.
 * - Falls back gracefully if newer columns have not been migrated in Supabase yet.
 */
export async function syncUserPlanState(
  userId: string,
  supabase: SupabaseClient,
  nowMs: number = Date.now()
): Promise<UserPlanState> {
  let hasSubColumns = true;
  let { data, error } = await supabase
    .from('credits')
    .select(PLAN_COLUMNS)
    .eq('user_id', userId)
    .maybeSingle();

  if (error && isMissingColumnError(error)) {
    // Try pre-subscription columns (after 20261214000100 but before 20261222000100)
    hasSubColumns = false;
    const retry = await supabase
      .from('credits')
      .select(PLAN_COLUMNS_PRE_SUB)
      .eq('user_id', userId)
      .maybeSingle();
    if (retry.error && isMissingColumnError(retry.error)) {
      return readLegacyPlanState(userId, supabase);
    }
    data = retry.data as typeof data;
    error = retry.error;
  }

  let row = (data as PlanRow | null) ?? null;

  if (!row) {
    await addWelcomeCredits({ userId, supabase, amount: WELCOME_CREDITS });
    const { data: seeded } = await supabase
      .from('credits')
      .select(hasSubColumns ? PLAN_COLUMNS : PLAN_COLUMNS_PRE_SUB)
      .eq('user_id', userId)
      .maybeSingle();
    row = (seeded as PlanRow | null) ?? {
      balance: WELCOME_CREDITS,
      plan_id: 'free',
      quota_total: WELCOME_CREDITS,
      cycle_credits: WELCOME_CREDITS,
      plan_expires_at: null,
      cycle_resets_at: null,
      stripe_subscription_id: null,
      stripe_subscription_status: null,
      cancel_at_period_end: false,
    };
  }

  let balance = Math.max(0, Number(row.balance ?? 0));
  let planId = normalizePlanId(row.plan_id);
  let quotaTotal = Math.max(1, Number(row.quota_total ?? WELCOME_CREDITS));
  const cycleCredits = Math.max(1, Number(row.cycle_credits ?? WELCOME_CREDITS));
  let planExpiresAt = row.plan_expires_at ?? null;
  let cycleResetsAt = row.cycle_resets_at ?? null;
  let subscriptionId = row.stripe_subscription_id ?? null;
  let subscriptionStatus = row.stripe_subscription_status ?? null;
  let cancelAtPeriodEnd = Boolean(row.cancel_at_period_end);

  const expiresMs = planExpiresAt ? Date.parse(planExpiresAt) : null;
  const resetsMs = cycleResetsAt ? Date.parse(cycleResetsAt) : null;
  let autoRenew = isActiveAutoRenew({ subscriptionId, subscriptionStatus, cancelAtPeriodEnd });

  // 1. Handle expired subscription pass -> downgrade cleanly to Free with 0 periodic balance.
  if (shouldLazilyExpirePlan({ planId, expiresMs, autoRenew, nowMs })) {
    const updatePayload: Record<string, unknown> = {
      plan_id: 'free',
      balance: 0,
      quota_total: WELCOME_CREDITS,
      cycle_credits: WELCOME_CREDITS,
      plan_expires_at: null,
      cycle_resets_at: null,
      updated_at: new Date(nowMs).toISOString(),
    };
    if (hasSubColumns) {
      updatePayload.stripe_subscription_id = null;
      updatePayload.stripe_subscription_status = subscriptionStatus === 'past_due' ? 'past_due' : null;
      updatePayload.cancel_at_period_end = false;
    }

    const { data: updated } = await supabase
      .from('credits')
      .update(updatePayload)
      .eq('user_id', userId)
      .eq('plan_expires_at', planExpiresAt)
      .select('user_id');

    if (updated && updated.length > 0) {
      planId = 'free';
      balance = 0;
      quotaTotal = WELCOME_CREDITS;
      planExpiresAt = null;
      cycleResetsAt = null;
      subscriptionId = null;
      subscriptionStatus = subscriptionStatus === 'past_due' ? 'past_due' : null;
      cancelAtPeriodEnd = false;
      autoRenew = false;
    } else {
      planId = 'free';
      balance = 0;
      quotaTotal = WELCOME_CREDITS;
      planExpiresAt = null;
      cycleResetsAt = null;
      subscriptionId = null;
      subscriptionStatus = subscriptionStatus === 'past_due' ? 'past_due' : null;
      cancelAtPeriodEnd = false;
      autoRenew = false;
    }
  } else if (
    // 2. Handle active yearly pass crossing its 30-day cycle reset boundary.
    planId !== 'free' &&
    expiresMs !== null &&
    expiresMs > nowMs &&
    resetsMs !== null &&
    Number.isFinite(resetsMs) &&
    resetsMs <= nowMs
  ) {
    let nextResetMs = resetsMs;
    while (nextResetMs <= nowMs) {
      nextResetMs += CYCLE_MS;
    }
    const nextResetIso = nextResetMs < expiresMs ? new Date(nextResetMs).toISOString() : null;

    const { data: refreshed } = await supabase
      .from('credits')
      .update({
        balance: cycleCredits,
        quota_total: cycleCredits,
        cycle_resets_at: nextResetIso,
        updated_at: new Date(nowMs).toISOString(),
      })
      .eq('user_id', userId)
      .eq('cycle_resets_at', cycleResetsAt)
      .select('user_id');

    if (refreshed && refreshed.length > 0) {
      balance = cycleCredits;
      quotaTotal = cycleCredits;
      cycleResetsAt = nextResetIso;

      // Best-effort ledger entry for billing history.
      await supabase.from('credit_transactions').insert({
        user_id: userId,
        amount: cycleCredits,
        type: 'cycle_refresh',
        description: `Monthly quota refreshed (${planId})`,
      });
    }
  }

  // Clamp quotaTotal >= balance so percentage never looks broken if balance grew.
  if (balance > quotaTotal) {
    quotaTotal = balance;
  }

  const planTier = getPlanTier(planId);
  const effectiveExpiresMs = planExpiresAt ? Date.parse(planExpiresAt) : null;
  const planActive =
    planId !== 'free' &&
    (effectiveExpiresMs === null ||
      (autoRenew ? effectiveExpiresMs + AUTO_RENEW_GRACE_MS > nowMs : effectiveExpiresMs > nowMs));

  return {
    balance,
    quotaTotal,
    usagePercent: computeUsagePercent(balance, quotaTotal),
    planId,
    planTier,
    isYearly: isYearlyPlan(planId),
    planActive,
    planExpiresAt,
    cycleResetsAt,
    unlocked: planActive,
    subscriptionId,
    subscriptionStatus,
    cancelAtPeriodEnd,
    autoRenew,
  };
}

/** Graceful fallback when 20261214000100_plan_quota.sql has not yet been applied. */
async function readLegacyPlanState(
  userId: string,
  supabase: SupabaseClient
): Promise<UserPlanState> {
  const { data: creditRow } = await supabase
    .from('credits')
    .select('balance')
    .eq('user_id', userId)
    .maybeSingle();

  let balance: number;
  if (!creditRow) {
    await addWelcomeCredits({ userId, supabase, amount: WELCOME_CREDITS });
    const { data: seeded } = await supabase
      .from('credits')
      .select('balance')
      .eq('user_id', userId)
      .maybeSingle();
    balance = Math.max(0, Number(seeded?.balance ?? WELCOME_CREDITS));
  } else {
    balance = Math.max(0, Number(creditRow.balance ?? 0));
  }

  const { data: purchases } = await supabase
    .from('credit_transactions')
    .select('amount')
    .eq('user_id', userId)
    .eq('type', 'purchase')
    .order('created_at', { ascending: false })
    .limit(1);

  const hasPurchase = (purchases?.length ?? 0) > 0;
  const inferred = inferTierFromBalance(balance, hasPurchase);
  const latestPurchaseAmt = Number(purchases?.[0]?.amount ?? 0);
  const quotaTotal = Math.max(inferred.quotaTotal, latestPurchaseAmt || 0);

  return {
    balance,
    quotaTotal,
    usagePercent: computeUsagePercent(balance, quotaTotal),
    planId: inferred.planId,
    planTier: getPlanTier(inferred.planId),
    isYearly: false,
    planActive: hasPurchase && balance > 0,
    planExpiresAt: null,
    cycleResetsAt: null,
    unlocked: hasPurchase,
    subscriptionId: null,
    subscriptionStatus: null,
    cancelAtPeriodEnd: false,
    autoRenew: false,
  };
}

/**
 * Activates a purchased subscription pass atomically via `activate_plan_pass`.
 * Falls back to `addCreditsAtomic` if the SQL migration is not yet deployed.
 */
export async function activatePlanPass(params: {
  userId: string;
  planId: PlanId;
  cycleCredits: number;
  durationDays: number;
  cycles: number;
  description: string;
  stripePaymentIntentId?: string | null;
  supabase: SupabaseClient;
}): Promise<{
  ok: boolean;
  balance: number;
  alreadyApplied: boolean;
  planExpiresAt: string | null;
}> {
  const {
    userId,
    planId,
    cycleCredits,
    durationDays,
    cycles,
    description,
    stripePaymentIntentId = null,
    supabase,
  } = params;

  try {
    const { data, error } = await supabase.rpc('activate_plan_pass', {
      p_user_id: userId,
      p_plan_id: planId,
      p_cycle_credits: cycleCredits,
      p_duration_days: durationDays,
      p_cycles: cycles,
      p_description: description,
      p_stripe_payment_intent_id: stripePaymentIntentId,
    });

    if (!error && data) {
      const row = Array.isArray(data) ? data[0] : data;
      if (row && typeof row.ok === 'boolean') {
        return {
          ok: row.ok,
          balance: Number(row.balance ?? cycleCredits),
          alreadyApplied: Boolean(row.already_applied),
          planExpiresAt: typeof row.plan_expires_at === 'string' ? row.plan_expires_at : null,
        };
      }
    } else if (error && !isMissingFunctionError(error)) {
      console.error('[credits/plan] activate_plan_pass failed:', error);
      return { ok: false, balance: 0, alreadyApplied: false, planExpiresAt: null };
    }
  } catch (err) {
    console.error('[credits/plan] activate_plan_pass threw:', err);
  }

  // Fallback before migration is applied: credit the cycle quota atomically.
  const fallback = await addCreditsAtomic({
    userId,
    amount: cycleCredits,
    type: 'purchase',
    description,
    stripePaymentIntentId,
    supabase,
  });
  return {
    ok: fallback.ok,
    balance: fallback.balance,
    alreadyApplied: false,
    planExpiresAt: null,
  };
}

/**
 * Atomically & idempotently renews a user's plan on a recurring Stripe `invoice.paid`
 * (`billing_reason = 'subscription_cycle'`). Resets cycle quota to 100% and aligns
 * `plan_expires_at` to Stripe's new period end.
 */
export async function renewPlanPass(params: {
  userId: string;
  planId: PlanId;
  cycleCredits: number;
  cycles: number;
  planExpiresAtIso: string;
  description: string;
  stripeInvoiceId: string;
  stripeSubscriptionId?: string | null;
  supabase: SupabaseClient;
}): Promise<{ ok: boolean; balance: number; alreadyApplied: boolean }> {
  const {
    userId,
    planId,
    cycleCredits,
    cycles,
    planExpiresAtIso,
    description,
    stripeInvoiceId,
    stripeSubscriptionId = null,
    supabase,
  } = params;

  try {
    const { data, error } = await supabase.rpc('renew_plan_pass', {
      p_user_id: userId,
      p_plan_id: planId,
      p_cycle_credits: cycleCredits,
      p_cycles: cycles,
      p_plan_expires_at: planExpiresAtIso,
      p_description: description,
      p_stripe_invoice_id: stripeInvoiceId,
      p_stripe_subscription_id: stripeSubscriptionId,
    });

    if (!error && data) {
      const row = Array.isArray(data) ? data[0] : data;
      if (row && typeof row.ok === 'boolean') {
        return {
          ok: row.ok,
          balance: Number(row.balance ?? cycleCredits),
          alreadyApplied: Boolean(row.already_applied),
        };
      }
    } else if (error) {
      console.error('[credits/plan] renew_plan_pass failed:', error);
      return { ok: false, balance: 0, alreadyApplied: false };
    }
  } catch (err) {
    console.error('[credits/plan] renew_plan_pass threw:', err);
  }

  return { ok: false, balance: 0, alreadyApplied: false };
}

/**
 * Updates subscription metadata columns on `public.credits`.
 * When `expectedSubscriptionId` is supplied, the update only applies if the row's
 * current `stripe_subscription_id` matches it — preventing a delayed cancellation
 * webhook for an old subscription from overwriting a newly created replacement.
 */
export async function updateSubscriptionMeta(params: {
  userId: string;
  subscriptionId?: string | null;
  subscriptionStatus?: string | null;
  cancelAtPeriodEnd?: boolean;
  expectedSubscriptionId?: string;
  supabase: SupabaseClient;
}): Promise<boolean> {
  const {
    userId,
    subscriptionId,
    subscriptionStatus,
    cancelAtPeriodEnd,
    expectedSubscriptionId,
    supabase,
  } = params;

  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (subscriptionId !== undefined) patch.stripe_subscription_id = subscriptionId;
  if (subscriptionStatus !== undefined) patch.stripe_subscription_status = subscriptionStatus;
  if (cancelAtPeriodEnd !== undefined) patch.cancel_at_period_end = cancelAtPeriodEnd;

  let query = supabase.from('credits').update(patch).eq('user_id', userId);
  if (expectedSubscriptionId) {
    query = query.eq('stripe_subscription_id', expectedSubscriptionId);
  }

  const { error } = await query;
  if (error) {
    if (!isMissingColumnError(error)) {
      console.error('[credits/plan] updateSubscriptionMeta failed:', error);
    }
    return false;
  }
  return true;
}

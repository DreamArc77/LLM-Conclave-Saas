export type PlanTier = 'free' | 'lite' | 'pro' | 'max';
export type PaidPlanTier = 'lite' | 'pro' | 'max';
export type BillingInterval = 'monthly' | 'yearly';

export type PlanId =
  | 'free'
  | 'lite_monthly'
  | 'lite_yearly'
  | 'pro_monthly'
  | 'pro_yearly'
  | 'max_monthly'
  | 'max_yearly';

export type PaidPlanId = Exclude<PlanId, 'free'>;

export interface SubscriptionPlan {
  id: PaidPlanId;
  tier: PaidPlanTier;
  interval: BillingInterval;
  /** Display USD price for the full pass (one-time payment). */
  priceUsd: number;
  /** Approximate CNY display reference for zh-CN locale. */
  approxCny: number;
  /** Effective monthly USD price (priceUsd / 12 for yearly, priceUsd for monthly). */
  monthlyEquivUsd: number;
  /** Approximate monthly CNY reference for zh-CN locale. */
  approxMonthlyCny: number;
  /** Percentage saved compared to paying monthly (yearly plans only). */
  savePct?: number;
  /** Pass validity duration in days (30 for monthly, 365 for yearly). */
  durationDays: number;
  /** Number of 30-day quota cycles (1 for monthly, 12 for yearly). */
  cycles: number;
  /** Internal credit quota per 30-day cycle (never displayed as raw credits in UI). */
  cycleCredits: number;
  /** Relative capacity multiplier vs. Lite tier (1x / 4x / 14x). */
  quotaMultiplier: 1 | 4 | 14;
  /** Env var containing the live/test one-time Stripe Price ID (Checkout). */
  stripePriceEnvKey: string;
  /** Env var containing the live/test recurring Stripe Price ID (Card/Apple Pay/Link auto-renew). */
  stripeRecurringPriceEnvKey: string;
  popular?: boolean;
}

/**
 * Subscription-style one-time passes backed by Stripe `mode: 'payment'` so
 * Alipay, WeChat Pay, Apple Pay, and UnionPay/Visa/Mastercard all work on the
 * same checkout screen. Internally metered with credits and presented to users
 * strictly as remaining usage percentages and relative tier multipliers.
 */
export const SUBSCRIPTION_PLANS: SubscriptionPlan[] = [
  {
    id: 'lite_monthly',
    tier: 'lite',
    interval: 'monthly',
    priceUsd: 2.9,
    approxCny: 21,
    monthlyEquivUsd: 2.9,
    approxMonthlyCny: 21,
    durationDays: 30,
    cycles: 1,
    cycleCredits: 2_500,
    quotaMultiplier: 1,
    stripePriceEnvKey: 'STRIPE_PRICE_LITE_MONTHLY',
    stripeRecurringPriceEnvKey: 'STRIPE_RECURRING_PRICE_LITE_MONTHLY',
  },
  {
    id: 'lite_yearly',
    tier: 'lite',
    interval: 'yearly',
    priceUsd: 19.9,
    approxCny: 142,
    monthlyEquivUsd: 1.66,
    approxMonthlyCny: 12,
    savePct: 43,
    durationDays: 365,
    cycles: 12,
    cycleCredits: 2_500,
    quotaMultiplier: 1,
    stripePriceEnvKey: 'STRIPE_PRICE_LITE_YEARLY',
    stripeRecurringPriceEnvKey: 'STRIPE_RECURRING_PRICE_LITE_YEARLY',
  },
  {
    id: 'pro_monthly',
    tier: 'pro',
    interval: 'monthly',
    priceUsd: 7.9,
    approxCny: 56,
    monthlyEquivUsd: 7.9,
    approxMonthlyCny: 56,
    durationDays: 30,
    cycles: 1,
    cycleCredits: 10_000,
    quotaMultiplier: 4,
    stripePriceEnvKey: 'STRIPE_PRICE_PRO_MONTHLY',
    stripeRecurringPriceEnvKey: 'STRIPE_RECURRING_PRICE_PRO_MONTHLY',
    popular: true,
  },
  {
    id: 'pro_yearly',
    tier: 'pro',
    interval: 'yearly',
    priceUsd: 39.9,
    approxCny: 285,
    monthlyEquivUsd: 3.33,
    approxMonthlyCny: 24,
    savePct: 58,
    durationDays: 365,
    cycles: 12,
    cycleCredits: 10_000,
    quotaMultiplier: 4,
    stripePriceEnvKey: 'STRIPE_PRICE_PRO_YEARLY',
    stripeRecurringPriceEnvKey: 'STRIPE_RECURRING_PRICE_PRO_YEARLY',
    popular: true,
  },
  {
    id: 'max_monthly',
    tier: 'max',
    interval: 'monthly',
    priceUsd: 16.9,
    approxCny: 121,
    monthlyEquivUsd: 16.9,
    approxMonthlyCny: 121,
    durationDays: 30,
    cycles: 1,
    cycleCredits: 35_000,
    quotaMultiplier: 14,
    stripePriceEnvKey: 'STRIPE_PRICE_MAX_MONTHLY',
    stripeRecurringPriceEnvKey: 'STRIPE_RECURRING_PRICE_MAX_MONTHLY',
  },
  {
    id: 'max_yearly',
    tier: 'max',
    interval: 'yearly',
    priceUsd: 99.9,
    approxCny: 714,
    monthlyEquivUsd: 8.33,
    approxMonthlyCny: 59,
    savePct: 51,
    durationDays: 365,
    cycles: 12,
    cycleCredits: 35_000,
    quotaMultiplier: 14,
    stripePriceEnvKey: 'STRIPE_PRICE_MAX_YEARLY',
    stripeRecurringPriceEnvKey: 'STRIPE_RECURRING_PRICE_MAX_YEARLY',
  },
];

export function findSubscriptionPlan(planId: string | null | undefined): SubscriptionPlan | undefined {
  if (!planId) return undefined;
  return SUBSCRIPTION_PLANS.find((p) => p.id === planId);
}

export function findSubscriptionPlanByRecurringPriceId(
  priceId: string | null | undefined,
  env: Record<string, string | undefined> = process.env
): SubscriptionPlan | undefined {
  if (!priceId) return undefined;
  return SUBSCRIPTION_PLANS.find((p) => env[p.stripeRecurringPriceEnvKey] === priceId);
}

export function getPlansByInterval(interval: BillingInterval): SubscriptionPlan[] {
  return SUBSCRIPTION_PLANS.filter((p) => p.interval === interval);
}

export function getPlanTier(planId: string | null | undefined): PlanTier {
  if (!planId || planId === 'free') return 'free';
  if (planId.startsWith('max')) return 'max';
  if (planId.startsWith('pro')) return 'pro';
  if (planId.startsWith('lite')) return 'lite';
  return 'free';
}

export function isYearlyPlan(planId: string | null | undefined): boolean {
  return Boolean(planId && planId.endsWith('_yearly'));
}

/**
 * New user free welcome quota (internal credits).
 * Default trio costs 45 × 3 = 135 credits per round, so 450 covers 3 full
 * rounds of multi-model debate while moving high-intent users to upgrade cleanly.
 */
export const WELCOME_CREDITS = 450;

/**
 * Active uncompacted context token threshold after which post-relay background
 * rolling compaction runs automatically (keeping the latest complete user turn
 * verbatim and rolling strictly earlier turns into a structured summary).
 */
export const COMPACT_TRIGGER_TOKENS = 8000;

/**
 * Server-side pre-relay guardrail threshold. If incoming `priorContext` exceeds
 * this (e.g. legacy uncompacted session, rapid follow-up before background
 * compaction finished, or page reload), `/api/relay` compacts synchronously
 * before calling any debate model.
 */
export const SERVER_COMPACT_TRIGGER_TOKENS = 12000;

/** Max verbatim tokens kept in the latest-turn hot window when splitting for compaction. */
export const COMPACT_MAX_KEEP_TOKENS = 8000;

/** Minimum recent messages kept intact if a single turn itself exceeds COMPACT_MAX_KEEP_TOKENS. */
export const COMPACT_MIN_KEEP_MESSAGES = 4;

/** Legacy alias kept for backwards compatibility. */
export const COMPACT_TOKEN_THRESHOLD = COMPACT_TRIGGER_TOKENS;

/** Legacy alias kept for backwards compatibility. */
export const COMPACT_KEEP_RECENT = COMPACT_MIN_KEEP_MESSAGES;

/**
 * Hard limit on debate rounds enforced server-side.
 * Edit this value to change the maximum allowed rounds — redeploy to take effect.
 * The settings UI upper bound is synced to this value automatically.
 */
export const MAX_ROUNDS_HARD_LIMIT = 5;

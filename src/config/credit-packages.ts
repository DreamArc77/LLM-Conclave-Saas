export interface CreditPackage {
  id: string;
  name: string;
  baseCredits: number;
  bonusCredits: number;
  priceUsd: number;
  stripePriceEnvKey: string;
  popular?: boolean;
}

/** Total credits for a package */
export function totalCredits(pkg: CreditPackage): number {
  return pkg.baseCredits + pkg.bonusCredits;
}

/** Official exchange rate: 1 USD = 500 credits */
export const CREDITS_PER_USD = 500;

export const CREDIT_PACKAGES: CreditPackage[] = [
  {
    id: 'starter',
    name: 'Starter',
    baseCredits: 5_000,
    bonusCredits: 1_250,
    priceUsd: 9.9,
    stripePriceEnvKey: 'STRIPE_PRICE_STARTER',
  },
  {
    id: 'basic',
    name: 'Basic',
    baseCredits: 12_500,
    bonusCredits: 7_500,
    priceUsd: 24.9,
    stripePriceEnvKey: 'STRIPE_PRICE_BASIC',
    popular: true,
  },
  {
    id: 'pro',
    name: 'Pro',
    baseCredits: 25_000,
    bonusCredits: 25_000,
    priceUsd: 49.9,
    stripePriceEnvKey: 'STRIPE_PRICE_PRO',
  },
];

/**
 * New user welcome bonus. The default trio costs 45 + 80 + 10 = 135 credits per round,
 * so 1050 covers roughly two sessions (5 rounds + 2 rounds), or ~7 rounds total.
 * Free-tier access also includes MiniMax M3.1 Flash (28 credits/round); premium
 * presets are locked until the user has purchased credits at least once.
 */
export const WELCOME_CREDITS = 1050;

/** Extra credits granted to a new user who redeems an invite code */
export const INVITE_INVITEE_BONUS = 100;

/** Credits granted to the inviter for each successful referral */
export const INVITE_INVITER_BONUS = 350;

/** Maximum number of times a single invite code can be used */
export const INVITE_CODE_MAX_USES = 10;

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

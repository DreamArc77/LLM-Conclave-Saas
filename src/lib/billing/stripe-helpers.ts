import type Stripe from 'stripe';

/**
 * Payment method types that support off-session recurring Stripe Subscriptions
 * when collected via Checkout `mode: 'payment'` with per-method
 * `setup_future_usage: 'off_session'`.
 *
 * - `card` covers credit/debit cards as well as Apple Pay and Google Pay.
 * - `link` covers Stripe Link wallet payments.
 * - `alipay` and `wechat_pay` remain one-time passes.
 */
export function isAutoRenewPaymentMethodType(pmType: string | null | undefined): boolean {
  return pmType === 'card' || pmType === 'link';
}

/**
 * Extracts the Stripe Subscription ID from an Invoice object across both
 * `2026-02-25.clover` (`invoice.parent.subscription_details.subscription`) and
 * `2025-02-24.acacia` (`invoice.subscription`).
 */
export function extractInvoiceSubscriptionId(invoice: unknown): string | null {
  if (!invoice || typeof invoice !== 'object') return null;
  const inv = invoice as {
    subscription?: string | { id?: string } | null;
    parent?: {
      subscription_details?: {
        subscription?: string | { id?: string } | null;
      } | null;
    } | null;
  };

  const fromParent = inv.parent?.subscription_details?.subscription;
  if (typeof fromParent === 'string' && fromParent.length > 0) return fromParent;
  if (fromParent && typeof fromParent === 'object' && typeof fromParent.id === 'string') {
    return fromParent.id;
  }

  const legacy = inv.subscription;
  if (typeof legacy === 'string' && legacy.length > 0) return legacy;
  if (legacy && typeof legacy === 'object' && typeof legacy.id === 'string') {
    return legacy.id;
  }

  return null;
}

/**
 * Extracts `current_period_end` (Unix seconds) from a Subscription object across both
 * `2026-02-25.clover` (`items.data[0].current_period_end`) and
 * `2025-02-24.acacia` (`current_period_end`), with fallback to `trial_end`.
 */
export function extractSubscriptionPeriodEndSec(subscription: unknown): number | null {
  if (!subscription || typeof subscription !== 'object') return null;
  const sub = subscription as {
    current_period_end?: number | null;
    trial_end?: number | null;
    items?: {
      data?: Array<{ current_period_end?: number | null }>;
    };
  };

  const itemPeriodEnd = sub.items?.data?.[0]?.current_period_end;
  if (typeof itemPeriodEnd === 'number' && Number.isFinite(itemPeriodEnd) && itemPeriodEnd > 0) {
    return itemPeriodEnd;
  }
  if (typeof sub.current_period_end === 'number' && Number.isFinite(sub.current_period_end) && sub.current_period_end > 0) {
    return sub.current_period_end;
  }
  if (typeof sub.trial_end === 'number' && Number.isFinite(sub.trial_end) && sub.trial_end > 0) {
    return sub.trial_end;
  }
  return null;
}

/** Extracts the first recurring Price ID attached to a Stripe Subscription. */
export function extractSubscriptionPriceId(subscription: unknown): string | null {
  if (!subscription || typeof subscription !== 'object') return null;
  const sub = subscription as {
    items?: {
      data?: Array<{ price?: string | { id?: string } | null }>;
    };
  };
  const price = sub.items?.data?.[0]?.price;
  if (typeof price === 'string' && price.length > 0) return price;
  if (price && typeof price === 'object' && typeof price.id === 'string') return price.id;
  return null;
}

/**
 * Only recurring renewal invoices with actual payment collected should trigger
 * quota renewal. This explicitly ignores the $0 `subscription_create` trial
 * invoice emitted immediately when a deferred subscription is created.
 */
export function shouldProcessRecurringInvoice(invoice: unknown): boolean {
  if (!invoice || typeof invoice !== 'object') return false;
  const inv = invoice as { billing_reason?: string | null; amount_paid?: number | null };
  return inv.billing_reason === 'subscription_cycle' && typeof inv.amount_paid === 'number' && inv.amount_paid > 0;
}

/**
 * Computes the Unix timestamp (seconds) for `trial_end` on a newly created
 * deferred Subscription so the first recurring charge lands exactly when the
 * upfront paid period expires.
 */
export function computeDeferredTrialEndSec(
  planExpiresAtIso: string | null | undefined,
  durationDays: number,
  nowMs: number = Date.now()
): number {
  const minTrialEndSec = Math.floor(nowMs / 1000) + 600; // >= 10 min in future
  if (planExpiresAtIso) {
    const parsedMs = Date.parse(planExpiresAtIso);
    if (Number.isFinite(parsedMs)) {
      const parsedSec = Math.floor(parsedMs / 1000);
      if (parsedSec >= minTrialEndSec) {
        return parsedSec;
      }
    }
  }
  return Math.max(minTrialEndSec, Math.floor(nowMs / 1000) + durationDays * 86_400);
}

/**
 * Clear, localized disclosure rendered above the submit button in Stripe Hosted Checkout
 * so card/wallet buyers explicitly see auto-renewal terms before authorizing payment.
 */
export function getAutoRenewDisclosure(
  locale: Stripe.Checkout.SessionCreateParams.Locale
): string {
  if (locale === 'zh') {
    return '银行卡 / Apple Pay / Google Pay / Link 将开启到期自动续费（可随时在账户页取消）；支付宝 / 微信为单次付款。';
  }
  if (locale === 'ja') {
    return 'カード・Apple Pay・Google Pay・Linkは自動更新されます（アカウント画面からいつでも解約可能）。Alipay・WeChat Payは1回払いとなります。';
  }
  return 'Card, Apple Pay, Google Pay, and Link renew automatically each cycle (cancel anytime in Account). Alipay & WeChat Pay are one-time payments.';
}

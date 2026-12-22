import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getStripe } from '@/lib/stripe';
import { createAdminClient } from '@/lib/supabase/server';
import { addCreditsAtomic } from '@/lib/credits/deduct';
import {
  activatePlanPass,
  renewPlanPass,
  updateSubscriptionMeta,
} from '@/lib/credits/plan';
import {
  findSubscriptionPlan,
  findSubscriptionPlanByRecurringPriceId,
  type PlanId,
  type SubscriptionPlan,
} from '@/config/credit-packages';
import {
  computeDeferredTrialEndSec,
  extractInvoiceSubscriptionId,
  extractSubscriptionPeriodEndSec,
  extractSubscriptionPriceId,
  isAutoRenewPaymentMethodType,
  shouldProcessRecurringInvoice,
} from '@/lib/billing/stripe-helpers';

export const dynamic = 'force-dynamic';

function formatPlanDescription(planId: string, kind: 'purchase' | 'renewal' = 'purchase'): string {
  const plan = findSubscriptionPlan(planId);
  if (!plan) return kind === 'renewal' ? `Subscription renewal (${planId})` : `Subscription pass (${planId})`;
  const tierLabel = plan.tier.charAt(0).toUpperCase() + plan.tier.slice(1);
  if (kind === 'renewal') {
    return plan.interval === 'yearly'
      ? `${tierLabel} Yearly Subscription Renewal`
      : `${tierLabel} Monthly Subscription Renewal`;
  }
  return plan.interval === 'yearly'
    ? `${tierLabel} Yearly Pass (1 Year)`
    : `${tierLabel} Monthly Pass (30 Days)`;
}

async function resolveUserIdByStripeCustomer(
  customerId: string | null | undefined,
  supabase: SupabaseClient
): Promise<string | null> {
  if (!customerId) return null;
  const { data } = await supabase
    .from('stripe_customers')
    .select('user_id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();
  return typeof data?.user_id === 'string' ? data.user_id : null;
}

/**
 * Cancels any previously stored active Stripe Subscription for this user so
 * upgrading/switching plans or repurchasing with Alipay/WeChat never results in
 * two concurrent recurring subscriptions double-billing the customer.
 */
async function cancelPriorSubscriptionIfAny(params: {
  userId: string;
  stripe: ReturnType<typeof getStripe>;
  supabase: SupabaseClient;
}): Promise<void> {
  const { userId, stripe, supabase } = params;
  try {
    const { data } = await supabase
      .from('credits')
      .select('stripe_subscription_id')
      .eq('user_id', userId)
      .maybeSingle();
    const oldSubId =
      typeof data?.stripe_subscription_id === 'string' ? data.stripe_subscription_id : null;
    if (!oldSubId) return;

    try {
      const existing = await stripe.subscriptions.retrieve(oldSubId);
      if (existing.status !== 'canceled' && existing.status !== 'incomplete_expired') {
        await stripe.subscriptions.cancel(oldSubId);
      }
    } catch (cancelErr) {
      console.warn('[billing/webhook] Could not cancel prior subscription', oldSubId, cancelErr);
    }

    await updateSubscriptionMeta({
      userId,
      subscriptionId: null,
      subscriptionStatus: null,
      cancelAtPeriodEnd: false,
      expectedSubscriptionId: oldSubId,
      supabase,
    });
  } catch (err) {
    console.warn('[billing/webhook] Prior subscription lookup skipped:', err);
  }
}

/**
 * After a successful Checkout `mode: 'payment'` charge, inspects the real payment
 * method used. For reusable card/wallet methods (`card` — incl. Apple Pay & Google Pay —
 * and `link`), attaches a deferred Stripe Subscription starting at `planExpiresAt`.
 *
 * Always wrapped in an isolated try/catch so any failure here NEVER affects
 * the already-granted upfront plan pass.
 */
async function maybeEnrollAutoRenewSubscription(params: {
  session: Stripe.Checkout.Session;
  userId: string;
  plan: SubscriptionPlan;
  stripePaymentIntentId: string | null;
  planExpiresAt: string | null;
  stripe: ReturnType<typeof getStripe>;
  supabase: SupabaseClient;
}): Promise<void> {
  const { session, userId, plan, stripePaymentIntentId, planExpiresAt, stripe, supabase } = params;

  if (process.env.DISABLE_CARD_AUTO_RENEW === 'true') return;
  if (session.metadata?.autoRenewEligible !== '1') return;

  const recurringPriceId = process.env[plan.stripeRecurringPriceEnvKey];
  if (!recurringPriceId || !stripePaymentIntentId) return;

  const customerId =
    typeof session.customer === 'string' ? session.customer : session.customer?.id ?? null;
  if (!customerId) return;

  try {
    const pi = await stripe.paymentIntents.retrieve(stripePaymentIntentId, {
      expand: ['payment_method'],
    });
    const pm =
      pi.payment_method && typeof pi.payment_method === 'object'
        ? (pi.payment_method as Stripe.PaymentMethod)
        : null;

    if (!pm || !isAutoRenewPaymentMethodType(pm.type)) {
      // Alipay / WeChat Pay / non-reusable method -> remain a clean one-time pass.
      return;
    }

    // Ensure PaymentMethod is attached to this customer before creating the subscription.
    const pmCustomerId =
      typeof pm.customer === 'string' ? pm.customer : pm.customer?.id ?? null;
    if (pmCustomerId !== customerId) {
      if (pmCustomerId) {
        console.warn('[billing/webhook] PM attached to unexpected customer, skipping auto-renew', pm.id);
        return;
      }
      await stripe.paymentMethods.attach(pm.id, { customer: customerId });
    }

    const trialEndSec = computeDeferredTrialEndSec(planExpiresAt, plan.durationDays);

    const subscription = await stripe.subscriptions.create(
      {
        customer: customerId,
        items: [{ price: recurringPriceId }],
        default_payment_method: pm.id,
        trial_end: trialEndSec,
        trial_settings: {
          end_behavior: { missing_payment_method: 'cancel' },
        },
        proration_behavior: 'none',
        metadata: {
          userId,
          planId: plan.id,
          sourcePaymentIntentId: stripePaymentIntentId,
          paymentMethodType: pm.type,
        },
      },
      {
        idempotencyKey: `sub_from_pi_${stripePaymentIntentId}`,
      }
    );

    await updateSubscriptionMeta({
      userId,
      subscriptionId: subscription.id,
      subscriptionStatus: subscription.status,
      cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
      supabase,
    });
  } catch (err) {
    console.error(
      '[billing/webhook] Auto-renew subscription enrollment failed (upfront pass intact):',
      { userId, planId: plan.id, stripePaymentIntentId, err }
    );
  }
}

async function handleInvoicePaid(
  invoice: Stripe.Invoice,
  stripe: ReturnType<typeof getStripe>,
  supabase: SupabaseClient
): Promise<void> {
  if (!shouldProcessRecurringInvoice(invoice)) {
    return;
  }

  const subId = extractInvoiceSubscriptionId(invoice);
  if (!subId) return;

  try {
    const subscription = await stripe.subscriptions.retrieve(subId);
    const customerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id ?? null;

    const userId =
      subscription.metadata?.userId ||
      (await resolveUserIdByStripeCustomer(customerId, supabase));

    const priceId = extractSubscriptionPriceId(subscription);
    const plan =
      findSubscriptionPlan(subscription.metadata?.planId) ??
      findSubscriptionPlanByRecurringPriceId(priceId);

    if (!userId || !plan) {
      console.error('[billing/webhook] invoice.paid missing userId or plan', {
        invoiceId: invoice.id,
        subId,
        userId,
        priceId,
      });
      return;
    }

    const periodEndSec = extractSubscriptionPeriodEndSec(subscription);
    const planExpiresAtIso = periodEndSec
      ? new Date(periodEndSec * 1000).toISOString()
      : new Date(Date.now() + plan.durationDays * 86_400_000).toISOString();

    const result = await renewPlanPass({
      userId,
      planId: plan.id as PlanId,
      cycleCredits: plan.cycleCredits,
      cycles: plan.cycles,
      planExpiresAtIso,
      description: formatPlanDescription(plan.id, 'renewal'),
      stripeInvoiceId: invoice.id,
      stripeSubscriptionId: subscription.id,
      supabase,
    });

    if (!result.ok) {
      console.error('[billing/webhook] renewPlanPass failed', { userId, invoiceId: invoice.id });
    }
  } catch (err) {
    console.error('[billing/webhook] handleInvoicePaid error:', invoice.id, err);
  }
}

async function handleInvoicePaymentFailed(
  invoice: Stripe.Invoice,
  stripe: ReturnType<typeof getStripe>,
  supabase: SupabaseClient
): Promise<void> {
  if (invoice.billing_reason !== 'subscription_cycle') return;
  const subId = extractInvoiceSubscriptionId(invoice);
  if (!subId) return;

  try {
    const subscription = await stripe.subscriptions.retrieve(subId);
    const customerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id ?? null;
    const userId =
      subscription.metadata?.userId ||
      (await resolveUserIdByStripeCustomer(customerId, supabase));
    if (!userId) return;

    await updateSubscriptionMeta({
      userId,
      subscriptionStatus: 'past_due',
      expectedSubscriptionId: subId,
      supabase,
    });
  } catch (err) {
    console.error('[billing/webhook] handleInvoicePaymentFailed error:', invoice.id, err);
  }
}

async function handleSubscriptionChange(
  subscription: Stripe.Subscription,
  deleted: boolean,
  supabase: SupabaseClient
): Promise<void> {
  const customerId =
    typeof subscription.customer === 'string'
      ? subscription.customer
      : subscription.customer?.id ?? null;
  const userId =
    subscription.metadata?.userId ||
    (await resolveUserIdByStripeCustomer(customerId, supabase));
  if (!userId) return;

  if (deleted || subscription.status === 'canceled' || subscription.status === 'incomplete_expired') {
    await updateSubscriptionMeta({
      userId,
      subscriptionId: null,
      subscriptionStatus: 'canceled',
      cancelAtPeriodEnd: false,
      expectedSubscriptionId: subscription.id,
      supabase,
    });
    return;
  }

  await updateSubscriptionMeta({
    userId,
    subscriptionStatus: subscription.status,
    cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
    expectedSubscriptionId: subscription.id,
    supabase,
  });
}

export async function POST(req: Request): Promise<Response> {
  const body = await req.text();
  const sig = req.headers.get('stripe-signature');

  if (!sig) {
    return new Response('Missing signature', { status: 400 });
  }

  const stripe = getStripe();
  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Webhook error';
    return new Response(`Webhook Error: ${msg}`, { status: 400 });
  }

  const supabase = createAdminClient();

  if (
    event.type === 'checkout.session.completed' ||
    event.type === 'checkout.session.async_payment_succeeded'
  ) {
    const session = event.data.object as Stripe.Checkout.Session;
    const meta = session.metadata ?? {};
    const { userId, planId, credits } = meta;

    if (session.payment_status === 'paid' && userId) {
      const stripePaymentIntentId =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id ?? null;

      const plan = findSubscriptionPlan(planId);
      if (plan) {
        // Step 1: Always grant the upfront paid plan pass first.
        const result = await activatePlanPass({
          userId,
          planId: plan.id as PlanId,
          cycleCredits: plan.cycleCredits,
          durationDays: plan.durationDays,
          cycles: plan.cycles,
          description: formatPlanDescription(plan.id, 'purchase'),
          stripePaymentIntentId,
          supabase,
        });

        if (!result.ok) {
          console.error('[billing/webhook] activatePlanPass failed for user', userId, plan.id);
        } else if (!result.alreadyApplied) {
          // Step 2: Cancel any previous recurring subscription to prevent double billing.
          await cancelPriorSubscriptionIfAny({ userId, stripe, supabase });
          // Step 3: For Card / Apple Pay / Google Pay / Link, attach deferred auto-renew.
          await maybeEnrollAutoRenewSubscription({
            session,
            userId,
            plan,
            stripePaymentIntentId,
            planExpiresAt: result.planExpiresAt,
            stripe,
            supabase,
          });
        }
      } else if (credits) {
        // Legacy fallback for in-flight checkout sessions created before the plan rollout.
        const creditsNum = parseInt(credits, 10);
        if (Number.isFinite(creditsNum) && creditsNum > 0) {
          const result = await addCreditsAtomic({
            userId,
            amount: creditsNum,
            type: 'purchase',
            description: 'Subscription pass purchase',
            stripePaymentIntentId,
            supabase,
          });

          if (!result.ok) {
            console.error('[billing/webhook] addCreditsAtomic failed for user', userId);
          }
        }
      }
    }
  } else if (event.type === 'invoice.paid') {
    await handleInvoicePaid(event.data.object as Stripe.Invoice, stripe, supabase);
  } else if (event.type === 'invoice.payment_failed') {
    await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice, stripe, supabase);
  } else if (event.type === 'customer.subscription.updated') {
    await handleSubscriptionChange(event.data.object as Stripe.Subscription, false, supabase);
  } else if (event.type === 'customer.subscription.deleted') {
    await handleSubscriptionChange(event.data.object as Stripe.Subscription, true, supabase);
  }

  return new Response('ok');
}

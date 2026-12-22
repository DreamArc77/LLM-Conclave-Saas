import type Stripe from 'stripe';
import { getStripe } from '@/lib/stripe';
import { createServerClient, createAdminClient } from '@/lib/supabase/server';
import { findSubscriptionPlan } from '@/config/credit-packages';
import { getAutoRenewDisclosure } from '@/lib/billing/stripe-helpers';

const REUSE_MIN_REMAINING_MS = 15 * 60 * 1000;

function mapCheckoutLocale(locale: unknown): Stripe.Checkout.SessionCreateParams.Locale {
  if (locale === 'zh-CN') return 'zh';
  if (locale === 'ja') return 'ja';
  if (locale === 'en') return 'en';
  return 'auto';
}

function isReusableOpenSession(
  session: Stripe.Checkout.Session,
  opts: {
    userId: string;
    planId: string;
    locale: Stripe.Checkout.SessionCreateParams.Locale;
    enableAutoRenew: boolean;
  }
): boolean {
  if (session.status !== 'open' || session.payment_status !== 'unpaid' || !session.url) {
    return false;
  }
  const sessionPlanId = session.metadata?.planId ?? session.metadata?.packageId;
  if (session.metadata?.userId !== opts.userId || sessionPlanId !== opts.planId) {
    return false;
  }
  if (session.expires_at * 1000 <= Date.now() + REUSE_MIN_REMAINING_MS) {
    return false;
  }

  const pmTypes = session.payment_method_types ?? [];
  const sessionIsCardOnly = pmTypes.length === 1 && pmTypes[0] === 'card';
  if (sessionIsCardOnly) {
    return false;
  }
  if (session.metadata?.wechatPayClient !== 'web' && !pmTypes.includes('wechat_pay')) {
    return false;
  }
  if (opts.enableAutoRenew && session.metadata?.autoRenewEligible !== '1') {
    return false;
  }
  if (!opts.enableAutoRenew && session.metadata?.autoRenewEligible === '1') {
    return false;
  }
  if (opts.locale !== 'auto' && session.locale && session.locale !== opts.locale) {
    return false;
  }

  // Only reuse when no payment attempt is currently in flight / pending external action.
  const pi =
    typeof session.payment_intent === 'object' && session.payment_intent !== null
      ? (session.payment_intent as Stripe.PaymentIntent)
      : null;
  if (session.payment_intent && !pi) {
    return false;
  }
  if (pi && pi.status !== 'requires_payment_method') {
    return false;
  }

  return true;
}

export async function POST(req: Request): Promise<Response> {
  const supabase = await createServerClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let planId: string;
  let locale: Stripe.Checkout.SessionCreateParams.Locale;
  try {
    const body = await req.json();
    planId = typeof body.planId === 'string' ? body.planId : body.packageId;
    locale = mapCheckoutLocale(body.locale);
  } catch {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const plan = findSubscriptionPlan(planId);
  if (!plan) {
    return Response.json({ error: 'Invalid plan' }, { status: 400 });
  }

  const priceId = process.env[plan.stripePriceEnvKey];
  if (!priceId) {
    return Response.json({ error: 'Price not configured' }, { status: 500 });
  }

  const recurringPriceId = process.env[plan.stripeRecurringPriceEnvKey];
  const enableAutoRenew =
    Boolean(recurringPriceId) && process.env.DISABLE_CARD_AUTO_RENEW !== 'true';

  let stripe: ReturnType<typeof getStripe>;
  try {
    stripe = getStripe();
  } catch {
    return Response.json({ error: 'Stripe not configured' }, { status: 500 });
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';

  try {
    // Find or create Stripe customer
    const admin = createAdminClient();
    const { data: existing } = await admin
      .from('stripe_customers')
      .select('stripe_customer_id')
      .eq('user_id', user.id)
      .single();

    let customerId: string;
    if (existing?.stripe_customer_id) {
      customerId = existing.stripe_customer_id;
    } else {
      const customer = await stripe.customers.create({
        email: user.email,
        metadata: { supabase_user_id: user.id },
      });
      customerId = customer.id;
      await admin.from('stripe_customers').insert({
        user_id: user.id,
        stripe_customer_id: customerId,
      });
    }

    // Reuse an existing open session for the same user/plan to avoid
    // creating duplicate abandoned sessions & timed-out charges.
    try {
      const openSessions = await stripe.checkout.sessions.list({
        customer: customerId,
        status: 'open',
        limit: 10,
        expand: ['data.payment_intent'],
      });
      const reusable = openSessions.data.find((s) =>
        isReusableOpenSession(s, {
          userId: user.id,
          planId: plan.id,
          locale,
          enableAutoRenew,
        })
      );
      if (reusable?.url) {
        return Response.json({ url: reusable.url, sessionId: reusable.id });
      }
    } catch {
      // Non-fatal: fall through to creating a fresh session.
    }

    const paymentMethodOptions: Stripe.Checkout.SessionCreateParams.PaymentMethodOptions = {
      // Always supply WeChat Pay web config so VPN buyers see WeChat Pay.
      wechat_pay: { client: 'web' },
      // Save reusable payment methods (Card / Apple Pay / Google Pay / Link) for
      // off-session recurring renewals without hiding Alipay or WeChat Pay.
      ...(enableAutoRenew
        ? {
            card: { setup_future_usage: 'off_session' },
            link: { setup_future_usage: 'off_session' },
          }
        : {}),
    };

    const params: Stripe.Checkout.SessionCreateParams = {
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      mode: 'payment',
      locale,
      payment_method_options: paymentMethodOptions,
      ...(enableAutoRenew
        ? {
            custom_text: {
              submit: { message: getAutoRenewDisclosure(locale) },
            },
          }
        : {}),
      // `{CHECKOUT_SESSION_ID}` is expanded by Stripe — lets /account verify the
      // real outcome instead of trusting the redirect alone.
      success_url: `${appUrl}/account?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/account?payment=cancelled&session_id={CHECKOUT_SESSION_ID}`,
      metadata: {
        userId: user.id,
        planId: plan.id,
        packageId: plan.id,
        tier: plan.tier,
        interval: plan.interval,
        durationDays: String(plan.durationDays),
        cycles: String(plan.cycles),
        cycleCredits: String(plan.cycleCredits),
        credits: String(plan.cycleCredits),
        wechatPayClient: 'web',
        ...(enableAutoRenew ? { autoRenewEligible: '1' } : {}),
      },
    };

    const session = await stripe.checkout.sessions.create(params);

    return Response.json({ url: session.url, sessionId: session.id });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Stripe error';
    return Response.json({ error: message }, { status: 500 });
  }
}

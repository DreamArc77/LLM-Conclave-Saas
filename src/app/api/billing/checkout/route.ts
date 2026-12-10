import type Stripe from 'stripe';
import { getStripe } from '@/lib/stripe';
import { createServerClient, createAdminClient } from '@/lib/supabase/server';
import { CREDIT_PACKAGES, totalCredits } from '@/config/credit-packages';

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
    packageId: string;
    cardOnly: boolean;
    locale: Stripe.Checkout.SessionCreateParams.Locale;
  }
): boolean {
  if (session.status !== 'open' || session.payment_status !== 'unpaid' || !session.url) {
    return false;
  }
  if (session.metadata?.userId !== opts.userId || session.metadata?.packageId !== opts.packageId) {
    return false;
  }
  if (session.expires_at * 1000 <= Date.now() + REUSE_MIN_REMAINING_MS) {
    return false;
  }

  const pmTypes = session.payment_method_types ?? [];
  const sessionIsCardOnly = pmTypes.length === 1 && pmTypes[0] === 'card';
  if (sessionIsCardOnly !== opts.cardOnly) {
    return false;
  }
  // Never reuse a legacy non-card session that lacks WeChat Pay web config.
  if (!opts.cardOnly && session.metadata?.wechatPayClient !== 'web' && !pmTypes.includes('wechat_pay')) {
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

  let packageId: string;
  let paymentMethod: string | undefined;
  let locale: Stripe.Checkout.SessionCreateParams.Locale;
  try {
    const body = await req.json();
    packageId = body.packageId;
    paymentMethod = typeof body.paymentMethod === 'string' ? body.paymentMethod : undefined;
    locale = mapCheckoutLocale(body.locale);
  } catch {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }

  const pkg = CREDIT_PACKAGES.find((p) => p.id === packageId);
  if (!pkg) {
    return Response.json({ error: 'Invalid package' }, { status: 400 });
  }

  const priceId = process.env[pkg.stripePriceEnvKey];
  if (!priceId) {
    return Response.json({ error: 'Price not configured' }, { status: 500 });
  }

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

    const cardOnly = paymentMethod === 'card';

    // Reuse an existing open session for the same user/package/mode to avoid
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
          packageId: pkg.id,
          cardOnly,
          locale,
        })
      );
      if (reusable?.url) {
        return Response.json({ url: reusable.url, sessionId: reusable.id });
      }
    } catch {
      // Non-fatal: fall through to creating a fresh session.
    }

    const params: Stripe.Checkout.SessionCreateParams = {
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      mode: 'payment',
      locale,
      // `{CHECKOUT_SESSION_ID}` is expanded by Stripe — lets /account verify the
      // real outcome instead of trusting the redirect alone.
      success_url: `${appUrl}/account?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/account?payment=cancelled&session_id={CHECKOUT_SESSION_ID}`,
      metadata: {
        userId: user.id,
        packageId: pkg.id,
        credits: String(totalCredits(pkg)),
        ...(cardOnly ? {} : { wechatPayClient: 'web' }),
      },
    };

    // Optional: restrict to card only. UnionPay cards are accepted by Stripe's
    // card method, so this is the reliable fallback when Alipay / WeChat Pay are
    // declined for cross-border reasons.
    if (cardOnly) {
      params.payment_method_types = ['card'];
    } else {
      // Required by Stripe Checkout so WeChat Pay remains eligible even when
      // buyers are behind a VPN and Adaptive Pricing does not infer CNY.
      params.payment_method_options = {
        wechat_pay: { client: 'web' },
      };
    }

    const session = await stripe.checkout.sessions.create(params);

    return Response.json({ url: session.url, sessionId: session.id });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Stripe error';
    return Response.json({ error: message }, { status: 500 });
  }
}

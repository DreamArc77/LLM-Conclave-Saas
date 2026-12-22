import { getStripe } from '@/lib/stripe';
import { createServerClient, createAdminClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Creates a Stripe Customer Portal session so subscribers on auto-renewing
 * Card / Apple Pay / Google Pay / Link plans can cancel, resume, update their
 * payment method, or download invoices.
 */
export async function POST(): Promise<Response> {
  const supabase = await createServerClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let stripe: ReturnType<typeof getStripe>;
  try {
    stripe = getStripe();
  } catch {
    return Response.json({ error: 'Stripe not configured' }, { status: 500 });
  }

  const admin = createAdminClient();
  const { data: customerRow } = await admin
    .from('stripe_customers')
    .select('stripe_customer_id')
    .eq('user_id', user.id)
    .maybeSingle();

  const customerId = customerRow?.stripe_customer_id;
  if (!customerId) {
    return Response.json({ error: 'No billing account found' }, { status: 404 });
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';

  try {
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${appUrl}/account`,
    });
    return Response.json({ url: portalSession.url });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to open billing portal';
    console.error('[billing/portal] Failed to create portal session:', err);
    return Response.json({ error: message }, { status: 500 });
  }
}

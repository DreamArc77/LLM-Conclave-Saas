import { getStripe } from '@/lib/stripe';
import { createAdminClient } from '@/lib/supabase/server';
import { addCreditsAtomic } from '@/lib/credits/deduct';
import { activatePlanPass } from '@/lib/credits/plan';
import { findSubscriptionPlan, type PlanId } from '@/config/credit-packages';

export const dynamic = 'force-dynamic';

function formatPlanDescription(planId: string): string {
  const plan = findSubscriptionPlan(planId);
  if (!plan) return `Subscription pass (${planId})`;
  const tierLabel = plan.tier.charAt(0).toUpperCase() + plan.tier.slice(1);
  return plan.interval === 'yearly'
    ? `${tierLabel} Yearly Pass (1 Year)`
    : `${tierLabel} Monthly Pass (30 Days)`;
}

export async function POST(req: Request): Promise<Response> {
  const body = await req.text();
  const sig = req.headers.get('stripe-signature');

  if (!sig) {
    return new Response('Missing signature', { status: 400 });
  }

  const stripe = getStripe();
  let event: import('stripe').Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(body, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Webhook error';
    return new Response(`Webhook Error: ${msg}`, { status: 400 });
  }

  if (
    event.type === 'checkout.session.completed' ||
    event.type === 'checkout.session.async_payment_succeeded'
  ) {
    const session = event.data.object as import('stripe').Stripe.Checkout.Session;
    const meta = session.metadata ?? {};
    const { userId, planId, credits } = meta;

    if (session.payment_status === 'paid' && userId) {
      const stripePaymentIntentId =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id ?? null;
      const supabase = createAdminClient();

      const plan = findSubscriptionPlan(planId);
      if (plan) {
        const result = await activatePlanPass({
          userId,
          planId: plan.id as PlanId,
          cycleCredits: plan.cycleCredits,
          durationDays: plan.durationDays,
          cycles: plan.cycles,
          description: formatPlanDescription(plan.id),
          stripePaymentIntentId,
          supabase,
        });

        if (!result.ok) {
          console.error('[billing/webhook] activatePlanPass failed for user', userId, plan.id);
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
  }

  return new Response('ok');
}

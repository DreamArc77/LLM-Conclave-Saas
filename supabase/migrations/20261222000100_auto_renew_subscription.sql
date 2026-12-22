-- Additive schema for hybrid auto-renew subscriptions (Card / Apple Pay / Google Pay / Link)
-- alongside existing one-time passes (Alipay / WeChat Pay).
--
-- Safe to apply ahead of code deployment: all new columns are nullable or have safe defaults.

-- 1. Add subscription tracking columns to public.credits.
alter table public.credits
  add column if not exists stripe_subscription_id text,
  add column if not exists stripe_subscription_status text,
  add column if not exists cancel_at_period_end boolean not null default false;

create index if not exists credits_stripe_subscription_id_idx
  on public.credits (stripe_subscription_id)
  where stripe_subscription_id is not null;

-- 2. Atomic & idempotent renewal RPC for recurring Stripe `invoice.paid` events.
-- Resets balance & quota_total cleanly to the new cycle allowance (never stacking
-- unused expired-cycle credits) and aligns plan_expires_at to Stripe's period end.
create or replace function public.renew_plan_pass(
  p_user_id uuid,
  p_plan_id text,
  p_cycle_credits integer,
  p_cycles integer,
  p_plan_expires_at timestamptz,
  p_description text,
  p_stripe_invoice_id text,
  p_stripe_subscription_id text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing record;
  v_already boolean := false;
  v_resets_at timestamptz;
begin
  -- Idempotency: ignore duplicate Stripe webhook deliveries for the same Invoice.
  if p_stripe_invoice_id is not null then
    select exists (
      select 1
        from public.credit_transactions
       where stripe_payment_intent_id = p_stripe_invoice_id
         and type = 'purchase'
    ) into v_already;

    if v_already then
      select balance, plan_id, quota_total, plan_expires_at
        into v_existing
        from public.credits
       where user_id = p_user_id;

      return jsonb_build_object(
        'ok', true,
        'already_applied', true,
        'balance', coalesce(v_existing.balance, p_cycle_credits),
        'plan_id', coalesce(v_existing.plan_id, p_plan_id),
        'plan_expires_at', coalesce(v_existing.plan_expires_at, p_plan_expires_at)
      );
    end if;
  end if;

  if p_cycles > 1 then
    v_resets_at := now() + interval '30 days';
    if v_resets_at >= p_plan_expires_at then
      v_resets_at := null;
    end if;
  else
    v_resets_at := null;
  end if;

  insert into public.credits (
    user_id,
    balance,
    plan_id,
    quota_total,
    cycle_credits,
    plan_expires_at,
    cycle_resets_at,
    stripe_subscription_id,
    stripe_subscription_status,
    cancel_at_period_end,
    updated_at
  )
  values (
    p_user_id,
    p_cycle_credits,
    p_plan_id,
    p_cycle_credits,
    p_cycle_credits,
    p_plan_expires_at,
    v_resets_at,
    p_stripe_subscription_id,
    'active',
    false,
    now()
  )
  on conflict (user_id) do update
    set balance = excluded.balance,
        plan_id = excluded.plan_id,
        quota_total = excluded.quota_total,
        cycle_credits = excluded.cycle_credits,
        plan_expires_at = excluded.plan_expires_at,
        cycle_resets_at = excluded.cycle_resets_at,
        stripe_subscription_id = coalesce(excluded.stripe_subscription_id, public.credits.stripe_subscription_id),
        stripe_subscription_status = 'active',
        cancel_at_period_end = false,
        updated_at = now();

  begin
    insert into public.credit_transactions
      (user_id, amount, type, description, stripe_payment_intent_id)
    values
      (p_user_id, p_cycle_credits, 'purchase', p_description, p_stripe_invoice_id);
  exception
    when check_violation then
      raise warning 'credit_transactions rejected renewal row';
    when foreign_key_violation then
      raise warning 'credit_transactions missing reference for user %', p_user_id;
  end;

  return jsonb_build_object(
    'ok', true,
    'already_applied', false,
    'balance', p_cycle_credits,
    'quota_total', p_cycle_credits,
    'plan_id', p_plan_id,
    'plan_expires_at', p_plan_expires_at,
    'cycle_resets_at', v_resets_at
  );
end;
$$;

revoke all on function public.renew_plan_pass(uuid, text, integer, integer, timestamptz, text, text, text)
  from public, anon, authenticated;

grant execute on function public.renew_plan_pass(uuid, text, integer, integer, timestamptz, text, text, text)
  to service_role;

-- Subscription-style pass schema & legacy customer migration for LLM Conclave.
--
-- Apply in the Supabase SQL Editor (or `supabase db push`) before or alongside
-- deploying the app update. The server falls back gracefully if these columns
-- or RPCs are not yet present.

-- 1. Extend credit_transactions.type CHECK constraint to allow 'cycle_refresh'.
alter table public.credit_transactions
  drop constraint if exists credit_transactions_type_check;

alter table public.credit_transactions
  add constraint credit_transactions_type_check
  check (type in ('purchase', 'relay_spend', 'bonus', 'relay_refund', 'cycle_refresh'));

-- 2. Add subscription pass tracking columns to public.credits.
alter table public.credits
  add column if not exists plan_id text not null default 'free',
  add column if not exists quota_total integer not null default 600,
  add column if not exists cycle_credits integer not null default 600,
  add column if not exists plan_expires_at timestamptz,
  add column if not exists cycle_resets_at timestamptz;

-- 3. Migrate existing paid customers (with any prior 'purchase' row) into
-- matching active subscription passes based on remaining balance so no paid
-- value is lost and the UI operates on a single unified subscription model.
update public.credits as c
   set plan_id = case
         when c.balance > 9000 then 'max_monthly'
         when c.balance > 2500 then 'pro_monthly'
         when c.balance > 0 then 'lite_monthly'
         else 'free'
       end,
       quota_total = case
         when c.balance > 9000 then greatest(c.balance, 13500)
         when c.balance > 2500 then greatest(c.balance, 4500)
         when c.balance > 0 then greatest(c.balance, 1500)
         else 600
       end,
       cycle_credits = case
         when c.balance > 9000 then 13500
         when c.balance > 2500 then 4500
         when c.balance > 0 then 1500
         else 600
       end,
       plan_expires_at = case
         when c.balance > 9000 then now() + interval '60 days'
         when c.balance > 0 then now() + interval '30 days'
         else null
       end,
       cycle_resets_at = null,
       updated_at = now()
 where c.plan_id = 'free'
   and c.plan_expires_at is null
   and exists (
     select 1
       from public.credit_transactions t
      where t.user_id = c.user_id
        and t.type = 'purchase'
   );

-- 4. Backfill existing free users' quota_total so percentage meter never exceeds 100%.
update public.credits as c
   set quota_total = greatest(c.balance, 600),
       cycle_credits = 600,
       updated_at = now()
 where c.plan_id = 'free'
   and c.plan_expires_at is null
   and c.quota_total < greatest(c.balance, 600);

-- 5. Atomic & idempotent pass activation RPC (called by Stripe webhook).
create or replace function public.activate_plan_pass(
  p_user_id uuid,
  p_plan_id text,
  p_cycle_credits integer,
  p_duration_days integer,
  p_cycles integer,
  p_description text,
  p_stripe_payment_intent_id text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing record;
  v_already boolean := false;
  v_new_balance integer;
  v_new_quota integer;
  v_expires_at timestamptz;
  v_resets_at timestamptz;
begin
  -- Idempotency: ignore duplicate Stripe webhook deliveries for the same PaymentIntent.
  if p_stripe_payment_intent_id is not null then
    select exists (
      select 1
        from public.credit_transactions
       where stripe_payment_intent_id = p_stripe_payment_intent_id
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
        'balance', coalesce(v_existing.balance, 0),
        'plan_id', coalesce(v_existing.plan_id, p_plan_id)
      );
    end if;
  end if;

  select balance, plan_id, plan_expires_at
    into v_existing
    from public.credits
   where user_id = p_user_id
     for update;

  if found and v_existing.plan_expires_at is not null and v_existing.plan_expires_at > now() then
    -- Early renewal or upgrade: carry over unexpired balance and extend duration fairly.
    v_new_balance := greatest(0, coalesce(v_existing.balance, 0)) + p_cycle_credits;
    v_new_quota := greatest(v_new_balance, p_cycle_credits);
    v_expires_at := greatest(now(), v_existing.plan_expires_at) + make_interval(days => p_duration_days);
  else
    -- Fresh activation from Free or expired pass: clean 100% cycle start.
    v_new_balance := p_cycle_credits;
    v_new_quota := p_cycle_credits;
    v_expires_at := now() + make_interval(days => p_duration_days);
  end if;

  if p_cycles > 1 then
    v_resets_at := now() + interval '30 days';
  else
    v_resets_at := null;
  end if;

  insert into public.credits (
    user_id, balance, plan_id, quota_total, cycle_credits, plan_expires_at, cycle_resets_at, updated_at
  )
  values (
    p_user_id, v_new_balance, p_plan_id, v_new_quota, p_cycle_credits, v_expires_at, v_resets_at, now()
  )
  on conflict (user_id) do update
    set balance = excluded.balance,
        plan_id = excluded.plan_id,
        quota_total = excluded.quota_total,
        cycle_credits = excluded.cycle_credits,
        plan_expires_at = excluded.plan_expires_at,
        cycle_resets_at = excluded.cycle_resets_at,
        updated_at = now();

  begin
    insert into public.credit_transactions
      (user_id, amount, type, description, stripe_payment_intent_id)
    values
      (p_user_id, p_cycle_credits, 'purchase', p_description, p_stripe_payment_intent_id);
  exception
    when check_violation then
      raise warning 'credit_transactions rejected purchase row';
    when foreign_key_violation then
      raise warning 'credit_transactions missing reference for user %', p_user_id;
  end;

  return jsonb_build_object(
    'ok', true,
    'already_applied', false,
    'balance', v_new_balance,
    'quota_total', v_new_quota,
    'plan_id', p_plan_id,
    'plan_expires_at', v_expires_at,
    'cycle_resets_at', v_resets_at
  );
end;
$$;

revoke all on function public.activate_plan_pass(uuid, text, integer, integer, integer, text, text)
  from public, anon, authenticated;

grant execute on function public.activate_plan_pass(uuid, text, integer, integer, integer, text, text)
  to service_role;

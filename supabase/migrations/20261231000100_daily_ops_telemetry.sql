-- Daily ops telemetry & automated Feishu report support.
--
-- 1. public.relay_usage_logs: server-side per-model token & cost telemetry.
-- 2. public.daily_ops_reports: idempotent daily report lock & archive.
-- 3. public.get_daily_ops_snapshot(): single-roundtrip SECURITY DEFINER RPC
--    (service_role only) aggregating users, sessions, tokens, and plan health.

-- 1. Per-call token & cost telemetry (server-only)
create table if not exists public.relay_usage_logs (
  id bigint generated always as identity primary key,
  session_id text not null,
  user_id uuid,
  model_id text not null,
  display_name text,
  task_type text not null default 'debate'
    check (task_type in ('debate', 'summary', 'compact', 'vote')),
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cached_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  estimated_cost_usd numeric(12, 6) not null default 0,
  truncated boolean not null default false,
  is_error boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_relay_usage_logs_created_at
  on public.relay_usage_logs (created_at desc);

alter table public.relay_usage_logs enable row level security;
revoke all on table public.relay_usage_logs from public, anon, authenticated;
grant select, insert on table public.relay_usage_logs to service_role;

-- 2. Idempotent daily report log & send lock (server-only)
create table if not exists public.daily_ops_reports (
  report_date date primary key,
  status text not null default 'sending'
    check (status in ('sending', 'sent', 'failed')),
  attempts integer not null default 1,
  metrics jsonb,
  error_message text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.daily_ops_reports enable row level security;
revoke all on table public.daily_ops_reports from public, anon, authenticated;
grant select, insert, update on table public.daily_ops_reports to service_role;

-- 3. Single-roundtrip daily ops aggregation RPC (service_role only)
create or replace function public.get_daily_ops_snapshot(
  p_start timestamptz,
  p_end timestamptz,
  p_prev_start timestamptz
) returns jsonb
language sql
stable
security definer
set search_path = public, auth, pg_temp
as $$
with
  new_user_ids as (
    select id
      from auth.users
     where created_at >= p_start
       and created_at < p_end
  ),
  active_cur as (
    select distinct user_id
      from (
        select user_id from public.chat_sessions
         where user_id is not null and created_at >= p_start and created_at < p_end
        union
        select user_id from public.credit_transactions
         where user_id is not null and type = 'relay_spend'
           and created_at >= p_start and created_at < p_end
        union
        select user_id from public.relay_usage_logs
         where user_id is not null and created_at >= p_start and created_at < p_end
      ) u
  ),
  active_prev as (
    select distinct user_id
      from (
        select user_id from public.chat_sessions
         where user_id is not null and created_at >= p_prev_start and created_at < p_start
        union
        select user_id from public.credit_transactions
         where user_id is not null and type = 'relay_spend'
           and created_at >= p_prev_start and created_at < p_start
        union
        select user_id from public.relay_usage_logs
         where user_id is not null and created_at >= p_prev_start and created_at < p_start
      ) u
  ),
  usage_cur as (
    select
      count(*)::integer as calls,
      coalesce(sum(input_tokens), 0)::bigint as input_tokens,
      coalesce(sum(output_tokens), 0)::bigint as output_tokens,
      coalesce(sum(cached_tokens), 0)::bigint as cached_tokens,
      coalesce(sum(cache_write_tokens), 0)::bigint as cache_write_tokens,
      coalesce(sum(estimated_cost_usd), 0)::numeric(12, 6) as estimated_cost_usd,
      count(*) filter (where is_error)::integer as error_calls,
      count(*) filter (where truncated)::integer as truncated_calls
    from public.relay_usage_logs
    where created_at >= p_start and created_at < p_end
  ),
  usage_prev as (
    select
      count(*)::integer as calls,
      coalesce(sum(input_tokens + output_tokens), 0)::bigint as total_tokens,
      coalesce(sum(estimated_cost_usd), 0)::numeric(12, 6) as estimated_cost_usd
    from public.relay_usage_logs
    where created_at >= p_prev_start and created_at < p_start
  ),
  top_models_cur as (
    select
      model_id,
      coalesce(max(display_name), model_id) as display_name,
      count(*)::integer as calls,
      coalesce(sum(input_tokens + output_tokens), 0)::bigint as total_tokens,
      coalesce(sum(estimated_cost_usd), 0)::numeric(12, 6) as cost_usd
    from public.relay_usage_logs
    where created_at >= p_start
      and created_at < p_end
      and task_type = 'debate'
    group by model_id
    order by calls desc, total_tokens desc
    limit 4
  ),
  chat_fallback_cur as (
    select
      count(*) filter (where role = 'assistant' and not is_system)::integer as assistant_msgs,
      count(*) filter (where role = 'user')::integer as user_msgs,
      round(coalesce(sum(length(content)), 0) / 2.5)::bigint as est_tokens
    from public.chat_messages
    where created_at >= p_start and created_at < p_end
  ),
  tx_cur as (
    select
      count(*) filter (where type = 'relay_spend')::integer as relay_runs,
      greatest(
        0,
        coalesce(sum(-amount) filter (where type = 'relay_spend'), 0)
        - coalesce(sum(amount) filter (where type = 'relay_refund'), 0)
      )::bigint as credits_net_spent,
      count(*) filter (where type = 'purchase')::integer as db_purchases
    from public.credit_transactions
    where created_at >= p_start and created_at < p_end
  ),
  tx_prev as (
    select
      count(*) filter (where type = 'relay_spend')::integer as relay_runs
    from public.credit_transactions
    where created_at >= p_prev_start and created_at < p_start
  ),
  membership_snap as (
    select
      count(*) filter (
        where plan_id <> 'free' and (plan_expires_at is null or plan_expires_at > now())
      )::integer as active_paid,
      count(*) filter (
        where plan_id like 'lite_%' and (plan_expires_at is null or plan_expires_at > now())
      )::integer as active_lite,
      count(*) filter (
        where plan_id like 'pro_%' and (plan_expires_at is null or plan_expires_at > now())
      )::integer as active_pro,
      count(*) filter (
        where plan_id like 'max_%' and (plan_expires_at is null or plan_expires_at > now())
      )::integer as active_max,
      count(*) filter (
        where stripe_subscription_id is not null
          and stripe_subscription_status in ('active', 'trialing')
          and not cancel_at_period_end
      )::integer as active_auto_renew,
      count(*) filter (
        where stripe_subscription_status = 'past_due'
      )::integer as past_due,
      count(*) filter (
        where plan_id = 'free'
          and balance <= 60
          and updated_at >= p_start
          and updated_at < p_end
      )::integer as free_exhausted_today,
      count(*) filter (
        where (plan_id like 'lite_%' or plan_id like 'pro_%')
          and (plan_expires_at is null or plan_expires_at > now())
          and balance * 100 / greatest(quota_total, 1) <= 15
      )::integer as paid_low_quota
    from public.credits
  )
select jsonb_build_object(
  'users', jsonb_build_object(
    'new_users', (select count(*)::integer from new_user_ids),
    'prev_new_users', (
      select count(*)::integer from auth.users
       where created_at >= p_prev_start and created_at < p_start
    ),
    'total_users', (select count(*)::integer from auth.users),
    'dau', (select count(*)::integer from active_cur),
    'prev_dau', (select count(*)::integer from active_prev),
    'new_users_activated', (
      select count(*)::integer
        from new_user_ids nu
       where exists (select 1 from active_cur ac where ac.user_id = nu.id)
    )
  ),
  'sessions', jsonb_build_object(
    'new_sessions', (
      select count(*)::integer from public.chat_sessions
       where created_at >= p_start and created_at < p_end
    ),
    'prev_new_sessions', (
      select count(*)::integer from public.chat_sessions
       where created_at >= p_prev_start and created_at < p_start
    ),
    'new_sessions_agent', (
      select count(*)::integer from public.chat_sessions
       where created_at >= p_start and created_at < p_end and source = 'agent'
    ),
    'total_sessions', (select count(*)::integer from public.chat_sessions),
    'relay_runs', (select relay_runs from tx_cur),
    'prev_relay_runs', (select relay_runs from tx_prev),
    'credits_net_spent', (select credits_net_spent from tx_cur),
    'db_purchases', (select db_purchases from tx_cur)
  ),
  'usage', jsonb_build_object(
    'calls', (select calls from usage_cur),
    'prev_calls', (select calls from usage_prev),
    'input_tokens', (select input_tokens from usage_cur),
    'output_tokens', (select output_tokens from usage_cur),
    'cached_tokens', (select cached_tokens from usage_cur),
    'cache_write_tokens', (select cache_write_tokens from usage_cur),
    'prev_total_tokens', (select total_tokens from usage_prev),
    'estimated_cost_usd', (select estimated_cost_usd from usage_cur),
    'prev_estimated_cost_usd', (select estimated_cost_usd from usage_prev),
    'error_calls', (select error_calls from usage_cur),
    'truncated_calls', (select truncated_calls from usage_cur),
    'top_models', coalesce(
      (select jsonb_agg(jsonb_build_object(
        'model_id', model_id,
        'display_name', display_name,
        'calls', calls,
        'total_tokens', total_tokens,
        'cost_usd', cost_usd
      )) from top_models_cur),
      '[]'::jsonb
    )
  ),
  'chat_fallback', (select to_jsonb(chat_fallback_cur.*) from chat_fallback_cur),
  'membership', (select to_jsonb(membership_snap.*) from membership_snap)
);
$$;

revoke all on function public.get_daily_ops_snapshot(timestamptz, timestamptz, timestamptz)
  from public, anon, authenticated;

grant execute on function public.get_daily_ops_snapshot(timestamptz, timestamptz, timestamptz)
  to service_role;

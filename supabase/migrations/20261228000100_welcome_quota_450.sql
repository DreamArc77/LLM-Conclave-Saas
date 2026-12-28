-- Align default Free-tier welcome quota for newly registered accounts to 450 credits
-- (3 full rounds with the default trio at 135 cr/round).
-- Existing users keep their current balance and quota_total untouched so their
-- displayed remaining usage percentage never shifts unexpectedly.

alter table public.credits
  alter column quota_total set default 450,
  alter column cycle_credits set default 450;

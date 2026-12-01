-- Cloud-holder tiers (Starter $5, Builder $25) and one-time $1 starter
-- inference allowance ledger.
--
-- Kept strictly separate from hosted-VM `token_tier_qualifications` and
-- `holder_admissions` so unlimited-seat Cloudflare Personal Agent / Home-Relay
-- access never enters the Proxmox VM waitlist or collides with Pro/Power rows.
--
-- Service-role only: RLS enabled with no client policies.

create table if not exists public.cloud_holder_qualifications (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  tier text not null check (tier in ('starter', 'builder')),
  token_key text not null check (token_key in ('hermesos', 'hivra')),
  token_address text not null,
  wallet_address text not null,
  threshold_code text not null check (threshold_code in ('STARTER_STANDARD', 'BUILDER_STANDARD')),
  qualifying_quantity numeric(78, 0) not null check (qualifying_quantity > 0),
  status text not null check (status in ('active', 'breach_grace', 'suspended')),
  qualified_at timestamptz not null default now(),
  breach_started_at timestamptz,
  last_evaluated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, tier),
  constraint cloud_holder_qualifications_breach_shape check (
    status <> 'breach_grace' or breach_started_at is not null
  )
);

create index if not exists cloud_holder_qualifications_user_status_idx
  on public.cloud_holder_qualifications (user_id, status);

alter table public.cloud_holder_qualifications enable row level security;

comment on table public.cloud_holder_qualifications is
  'Service-only durable grandfather-locked token qualifications for unlimited-seat cloud-holder tiers (Starter $5, Builder $25).';

create table if not exists public.cloud_starter_allowance_claims (
  id uuid primary key default gen_random_uuid(),
  user_id text not null unique,
  wallet_address text not null unique check (wallet_address = lower(wallet_address)),
  default_model text not null default 'deepseek-4.1-flash',
  granted_micro_usd bigint not null default 1000000 check (granted_micro_usd > 0),
  spent_micro_usd bigint not null default 0 check (spent_micro_usd >= 0 and spent_micro_usd <= granted_micro_usd),
  daily_cap_micro_usd bigint not null default 250000 check (daily_cap_micro_usd > 0),
  daily_day_utc date not null default (now() at time zone 'utc')::date,
  daily_spent_micro_usd bigint not null default 0 check (daily_spent_micro_usd >= 0),
  claimed_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.cloud_starter_allowance_claims enable row level security;

comment on table public.cloud_starter_allowance_claims is
  'Service-only anti-sybil ledger for the one-time $1.00 Starter/Builder inference allowance. Unique on both user_id and normalized lowercase wallet_address so moving $5 to a new account cannot re-claim; intentionally preserved across account deletion.';

-- Atomically debit the one-time $1.00 starter inference allowance with a
-- $0.25/day UTC burn cap. No time-lock: daily pacing only bounds bot drain.
create or replace function public.consume_cloud_starter_allowance(
  p_user_id text,
  p_cost_micro_usd bigint,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_row public.cloud_starter_allowance_claims%rowtype;
  v_today date := (p_now at time zone 'utc')::date;
  v_daily_spent bigint;
  v_new_spent bigint;
  v_new_daily_spent bigint;
begin
  if p_cost_micro_usd is null or p_cost_micro_usd <= 0 then
    return jsonb_build_object(
      'ok', false,
      'reason', 'invalid_cost'
    );
  end if;

  select *
    into v_row
    from public.cloud_starter_allowance_claims
   where user_id = p_user_id
     for update;

  if not found then
    return jsonb_build_object(
      'ok', false,
      'reason', 'not_claimed'
    );
  end if;

  if v_today > v_row.daily_day_utc then
    v_daily_spent := 0;
  else
    v_daily_spent := v_row.daily_spent_micro_usd;
  end if;

  if v_row.spent_micro_usd + p_cost_micro_usd > v_row.granted_micro_usd then
    return jsonb_build_object(
      'ok', false,
      'reason', 'exhausted',
      'remainingMicroUsd', greatest(v_row.granted_micro_usd - v_row.spent_micro_usd, 0),
      'remainingDailyMicroUsd', greatest(v_row.daily_cap_micro_usd - v_daily_spent, 0),
      'dayUtc', v_today::text
    );
  end if;

  if v_daily_spent + p_cost_micro_usd > v_row.daily_cap_micro_usd then
    return jsonb_build_object(
      'ok', false,
      'reason', 'daily_cap_reached',
      'remainingMicroUsd', greatest(v_row.granted_micro_usd - v_row.spent_micro_usd, 0),
      'remainingDailyMicroUsd', greatest(v_row.daily_cap_micro_usd - v_daily_spent, 0),
      'dayUtc', v_today::text
    );
  end if;

  v_new_spent := v_row.spent_micro_usd + p_cost_micro_usd;
  v_new_daily_spent := v_daily_spent + p_cost_micro_usd;

  update public.cloud_starter_allowance_claims
     set spent_micro_usd = v_new_spent,
         daily_day_utc = v_today,
         daily_spent_micro_usd = v_new_daily_spent,
         updated_at = p_now
   where id = v_row.id;

  return jsonb_build_object(
    'ok', true,
    'reason', 'consumed',
    'remainingMicroUsd', v_row.granted_micro_usd - v_new_spent,
    'remainingDailyMicroUsd', v_row.daily_cap_micro_usd - v_new_daily_spent,
    'dayUtc', v_today::text
  );
end;
$$;

revoke all on function public.consume_cloud_starter_allowance(text, bigint, timestamptz)
  from public, anon, authenticated;
grant execute on function public.consume_cloud_starter_allowance(text, bigint, timestamptz)
  to service_role;

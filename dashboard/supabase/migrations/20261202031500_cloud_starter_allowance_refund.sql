-- Atomic refund helper for pre-debited Starter/Builder inference & search holds
-- when an upstream Venice call fails or settles for less than the conservative
-- pre-debit ceiling. Service-role only.
create or replace function public.refund_cloud_starter_allowance(
  p_user_id text,
  p_refund_micro_usd bigint,
  p_day_utc date,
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
  v_new_spent bigint;
  v_new_daily_spent bigint;
begin
  if p_refund_micro_usd is null or p_refund_micro_usd <= 0 then
    return jsonb_build_object(
      'ok', false,
      'reason', 'invalid_refund'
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

  v_new_spent := greatest(0, v_row.spent_micro_usd - p_refund_micro_usd);
  if v_row.daily_day_utc = p_day_utc and v_today = p_day_utc then
    v_new_daily_spent := greatest(0, v_row.daily_spent_micro_usd - p_refund_micro_usd);
  elsif v_today > v_row.daily_day_utc then
    v_new_daily_spent := 0;
  else
    v_new_daily_spent := v_row.daily_spent_micro_usd;
  end if;

  update public.cloud_starter_allowance_claims
     set spent_micro_usd = v_new_spent,
         daily_day_utc = greatest(v_row.daily_day_utc, v_today),
         daily_spent_micro_usd = v_new_daily_spent,
         updated_at = p_now
   where id = v_row.id;

  return jsonb_build_object(
    'ok', true,
    'reason', 'refunded',
    'remainingMicroUsd', greatest(0, v_row.granted_micro_usd - v_new_spent),
    'remainingDailyMicroUsd', greatest(0, v_row.daily_cap_micro_usd - v_new_daily_spent),
    'dayUtc', v_today::text
  );
end;
$$;

revoke all on function public.refund_cloud_starter_allowance(text, bigint, date, timestamptz)
  from public, anon, authenticated;
grant execute on function public.refund_cloud_starter_allowance(text, bigint, date, timestamptz)
  to service_role;

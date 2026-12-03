-- Provide SQL SUM() RPCs for managed Venice wallet balances and monthly spend
-- caps so high-volume accounts never truncate at PostgREST's 1,000-row limit.

create or replace function public.get_managed_venice_wallet_totals(p_user_id text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  select jsonb_build_object(
    'card_total_micro_usd', coalesce((
      select sum(amount_micro_usd)::bigint
      from public.managed_venice_card_ledger_entries
      where user_id = p_user_id
    ), 0),
    'card_reserved_micro_usd', coalesce((
      select sum(reserved_micro_usd)::bigint
      from public.managed_venice_reservations
      where user_id = p_user_id
        and status = 'active'
        and wallet_type = 'card'
    ), 0),
    'hermesos_total_micro_usd', coalesce((
      select sum(remaining_value_micro_usd)::bigint
      from public.managed_venice_token_lots
      where user_id = p_user_id
        and status = 'active'
    ), 0),
    'hermesos_token_raw', coalesce((
      select sum(remaining_token_amount_raw)::text
      from public.managed_venice_token_lots
      where user_id = p_user_id
        and status = 'active'
    ), '0'),
    'hermesos_reserved_micro_usd', coalesce((
      select sum(reserved_micro_usd)::bigint
      from public.managed_venice_reservations
      where user_id = p_user_id
        and status = 'active'
        and wallet_type in ('hermesos', 'hivra')
    ), 0)
  );
$$;

create or replace function public.get_managed_venice_monthly_spend_micro_usd(
  p_user_id text,
  p_since timestamptz
)
returns bigint
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  select coalesce(sum(charged_micro_usd), 0)::bigint
  from public.managed_venice_usage_events
  where user_id = p_user_id
    and created_at >= p_since;
$$;

revoke all on function public.get_managed_venice_wallet_totals(text) from public, anon, authenticated;
grant execute on function public.get_managed_venice_wallet_totals(text) to service_role;

revoke all on function public.get_managed_venice_monthly_spend_micro_usd(text, timestamptz) from public, anon, authenticated;
grant execute on function public.get_managed_venice_monthly_spend_micro_usd(text, timestamptz) to service_role;

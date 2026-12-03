-- Enforce reservation isolation on token-lot debits (mirroring the card-wallet guard).
-- Without subtracting other active ('hermesos', 'hivra') reservations before draining
-- FIFO token lots, an unheld debit (overage / multimodal backlog) could consume lots
-- backing another in-flight request's active reservation.

create or replace function public.managed_venice_debit_wallet_locked(
  p_user_id text,
  p_wallet_type text,
  p_amount_micro_usd bigint,
  p_reference_id text,
  p_account_id uuid default null,
  p_exclude_reservation_id uuid default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owed bigint := p_amount_micro_usd;
  v_take bigint;
  v_next bigint;
  v_lot record;
  v_available bigint;
  v_account_id uuid := p_account_id;
begin
  if p_user_id is null or btrim(p_user_id) = '' then
    raise exception 'managed_venice_debit_invalid: user id is required' using errcode = '22023';
  end if;
  if p_reference_id is null or btrim(p_reference_id) = '' then
    raise exception 'managed_venice_debit_invalid: reference id is required' using errcode = '22023';
  end if;
  if p_amount_micro_usd is null or p_amount_micro_usd <= 0 then
    raise exception 'managed_venice_debit_invalid: amount must be a positive number of micro-USD'
      using errcode = '22023';
  end if;

  -- Reentrant within the transaction: callers may already hold it.
  perform pg_advisory_xact_lock(hashtext('managed_venice_wallet:' || p_user_id));

  if p_wallet_type in ('hermesos', 'hivra') then
    v_available :=
      coalesce((select sum(remaining_value_micro_usd) from public.managed_venice_token_lots
                where user_id = p_user_id
                  and status = 'active'
                  and remaining_value_micro_usd > 0), 0)
      - coalesce((select sum(reserved_micro_usd) from public.managed_venice_reservations
                  where user_id = p_user_id
                    and status = 'active'
                    and wallet_type in ('hermesos', 'hivra')
                    and (p_exclude_reservation_id is null or id <> p_exclude_reservation_id)), 0);

    if v_available < p_amount_micro_usd then
      raise exception 'managed_venice_insufficient_balance: token available=% debit=%',
        v_available, p_amount_micro_usd
        using errcode = 'P0001';
    end if;

    for v_lot in
      select id, remaining_value_micro_usd, remaining_token_amount_raw
        from public.managed_venice_token_lots
       where user_id = p_user_id
         and status = 'active'
         and remaining_value_micro_usd > 0
       order by created_at, id
       for update
    loop
      exit when v_owed <= 0;
      v_take := least(v_lot.remaining_value_micro_usd, v_owed);
      v_next := v_lot.remaining_value_micro_usd - v_take;
      update public.managed_venice_token_lots
         set remaining_value_micro_usd = v_next,
             remaining_token_amount_raw = case
               when v_next = 0 then 0
               else div(v_lot.remaining_token_amount_raw * v_next, v_lot.remaining_value_micro_usd)
             end,
             status = case when v_next = 0 then 'depleted' else 'active' end
       where id = v_lot.id;
      v_owed := v_owed - v_take;
    end loop;

    if v_owed > 0 then
      raise exception 'managed_venice_insufficient_balance: token lots short by % of %',
        v_owed, p_amount_micro_usd
        using errcode = 'P0001';
    end if;
    return;
  end if;

  if p_wallet_type is distinct from 'card' then
    raise exception 'managed_venice_debit_invalid: unknown wallet type %', p_wallet_type
      using errcode = '22023';
  end if;

  if v_account_id is null then
    select id into v_account_id
      from public.managed_venice_wallet_accounts
     where user_id = p_user_id;
  end if;

  v_available :=
    coalesce((select sum(amount_micro_usd) from public.managed_venice_card_ledger_entries
              where user_id = p_user_id), 0)
    - coalesce((select sum(reserved_micro_usd) from public.managed_venice_reservations
                where user_id = p_user_id
                  and status = 'active'
                  and wallet_type = 'card'
                  and (p_exclude_reservation_id is null or id <> p_exclude_reservation_id)), 0);

  if v_account_id is null or v_available < p_amount_micro_usd then
    raise exception 'managed_venice_insufficient_balance: card available=% debit=%',
      v_available, p_amount_micro_usd
      using errcode = 'P0001';
  end if;

  insert into public.managed_venice_card_ledger_entries
    (account_id, user_id, amount_micro_usd, source, actor, reason, reference_id, metadata)
  values
    (v_account_id, p_user_id, -p_amount_micro_usd, 'system', 'managed_venice_proxy',
     'managed_venice_debit', p_reference_id, '{}'::jsonb);
end;
$$;

revoke all on function public.managed_venice_debit_wallet_locked(text, text, bigint, text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.managed_venice_debit_wallet_locked(text, text, bigint, text, uuid, uuid) to service_role;

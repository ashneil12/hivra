-- Distinguish pre-broadcast withdrawal claims from claims that reached
-- transfer broadcast so stale-claim TTL cleanup never clears an uncertain
-- broadcast. Existing rows default safely to 'broadcast_attempted'.

alter table public.bankr_withdrawals
  add column if not exists stage text not null default 'broadcast_attempted';

do $$
begin
  alter table public.bankr_withdrawals
    add constraint bankr_withdrawals_stage_check
    check (stage in ('claimed_pre_send', 'broadcast_attempted'));
exception
  when duplicate_object then
    null;
end
$$;

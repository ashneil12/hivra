-- Universal Two-Disk Standby KVM Pool slots and atomic claim/assign RPCs.
-- Holds pre-booted generic Ubuntu + Docker + Node + QGA standby VMs per host
-- so any catalog app or core agent can wake/launch in seconds via scsi1 attach.

create table if not exists public.hivra_universal_standby_slots (
  id uuid primary key default gen_random_uuid(),
  host text not null,
  vmid integer not null check (vmid >= 100),
  private_ip text not null,
  base_image_sha256 text not null check (base_image_sha256 ~ '^[0-9a-f]{64}$'),
  provisioner_version text not null,
  status text not null check (status in ('staging', 'ready', 'claimed', 'assigned', 'retiring', 'retired')),
  fencing_epoch bigint not null default 1 check (fencing_epoch >= 1),
  claimed_by_operation_id uuid,
  assigned_agent_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (host, vmid)
);

create index if not exists idx_hivra_universal_standby_host_status
  on public.hivra_universal_standby_slots (host, status, updated_at asc);

alter table public.hivra_universal_standby_slots enable row level security;

create or replace function public.read_hivra_universal_standby(
  p_host text,
  p_status text default null
)
returns setof public.hivra_universal_standby_slots
language sql
security definer
set search_path = public
as $$
  select *
  from public.hivra_universal_standby_slots
  where host = p_host
    and (p_status is null or status = p_status)
  order by updated_at asc;
$$;

create or replace function public.claim_hivra_universal_standby(
  p_host text,
  p_operation_id uuid,
  p_base_image_sha256 text default null
)
returns setof public.hivra_universal_standby_slots
language plpgsql
security definer
set search_path = public
as $$
declare
  v_slot public.hivra_universal_standby_slots;
begin
  select *
    into v_slot
  from public.hivra_universal_standby_slots
  where host = p_host
    and status = 'ready'
    and (p_base_image_sha256 is null or base_image_sha256 = p_base_image_sha256)
  order by updated_at asc
  for update skip locked
  limit 1;

  if not found then
    return;
  end if;

  update public.hivra_universal_standby_slots
     set status = 'claimed',
         claimed_by_operation_id = p_operation_id,
         fencing_epoch = fencing_epoch + 1,
         updated_at = now()
   where id = v_slot.id
  returning * into v_slot;

  return next v_slot;
end;
$$;

create or replace function public.assign_hivra_universal_standby(
  p_slot_id uuid,
  p_operation_id uuid,
  p_agent_id uuid
)
returns setof public.hivra_universal_standby_slots
language plpgsql
security definer
set search_path = public
as $$
declare
  v_slot public.hivra_universal_standby_slots;
begin
  update public.hivra_universal_standby_slots
     set status = 'assigned',
         assigned_agent_id = p_agent_id,
         updated_at = now()
   where id = p_slot_id
     and status = 'claimed'
     and claimed_by_operation_id = p_operation_id
  returning * into v_slot;

  if found then
    return next v_slot;
  end if;
end;
$$;

revoke all on table public.hivra_universal_standby_slots from anon, authenticated;
revoke all on function public.read_hivra_universal_standby(text, text) from anon, authenticated;
revoke all on function public.claim_hivra_universal_standby(text, uuid, text) from anon, authenticated;
revoke all on function public.assign_hivra_universal_standby(uuid, uuid, uuid) from anon, authenticated;

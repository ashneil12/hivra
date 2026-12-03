-- Audit hardening:
-- 1. Explicitly revoke PUBLIC/anon/authenticated and grant service_role on universal standby slots & SECURITY DEFINER RPCs.
-- 2. Add lease-bounded expiry + explicit release RPC for managed gVisor pilot command claims so failed/crashed commands cannot deadlock a sandbox.

revoke all on table public.hivra_universal_standby_slots from public, anon, authenticated;
grant select, insert, update, delete on table public.hivra_universal_standby_slots to service_role;

revoke all on function public.read_hivra_universal_standby(text, text) from public, anon, authenticated;
revoke all on function public.claim_hivra_universal_standby(text, uuid, text) from public, anon, authenticated;
revoke all on function public.assign_hivra_universal_standby(uuid, uuid, uuid) from public, anon, authenticated;

grant execute on function public.read_hivra_universal_standby(text, text) to service_role;
grant execute on function public.claim_hivra_universal_standby(text, uuid, text) to service_role;
grant execute on function public.assign_hivra_universal_standby(uuid, uuid, uuid) to service_role;

alter table public.hivra_managed_gvisor_command_activity
  add column if not exists command_claimed_at timestamptz;

create or replace function public.claim_hivra_managed_gvisor_pilot_command(
  p_customer text,
  p_computer uuid,
  p_expires_at timestamptz
) returns uuid
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  command_claim uuid;
  stale_claim_cutoff timestamptz;
begin
  perform public.lock_hivra_owner_agent_slots(p_customer);
  if (p_expires_at > clock_timestamp()) is not true then return null; end if;
  perform 1 from public.hivra_agents agent
    where id = p_computer and user_id = p_customer and deployment_mode = 'hivra-managed'
      and computer_substrate = 'gvisor' and type = 'linux-terminal' and computer_profile = 'linux-terminal'
      and status = 'running' and desired_state = 'running' and operation_id is null
      and not exists (select 1 from public.hivra_managed_gvisor_tier_handoffs where computer_id = agent.id)
    for update;
  if not found then return null; end if;

  stale_claim_cutoff := clock_timestamp() - interval '10 minutes';
  insert into public.hivra_managed_gvisor_command_activity as activity(computer_id, command_claim_id, command_claimed_at)
    values (p_computer, gen_random_uuid(), clock_timestamp())
    on conflict (computer_id) do update
      set command_claim_id = excluded.command_claim_id,
          command_claimed_at = excluded.command_claimed_at
      where activity.command_claim_id is null
         or activity.command_claimed_at is null
         or activity.command_claimed_at <= stale_claim_cutoff
    returning command_claim_id into command_claim;
  return command_claim;
end $$;

create or replace function public.release_hivra_managed_gvisor_pilot_command(
  p_customer text,
  p_computer uuid,
  p_claim uuid
) returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  perform public.lock_hivra_owner_agent_slots(p_customer);
  update public.hivra_managed_gvisor_command_activity as activity
    set command_claim_id = null,
        command_claimed_at = null
    from public.hivra_agents as agent
    where agent.id = p_computer
      and agent.user_id = p_customer
      and activity.computer_id = agent.id
      and activity.command_claim_id = p_claim;
  return found;
end $$;

create or replace function public.claim_hivra_managed_gvisor_pilot_idle_stop(
  p_customer text,
  p_operator text,
  p_connection uuid,
  p_target uuid,
  p_revision bigint,
  p_expires_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  candidate uuid;
  cutoff timestamptz;
begin
  perform public.lock_hivra_owner_agent_slots(p_customer);
  if (p_expires_at > clock_timestamp()) is not true or p_customer = p_operator then return null; end if;
  cutoff := clock_timestamp() - interval '10 minutes';
  select agent.id into candidate
    from public.hivra_managed_gvisor_command_activity as activity
    join public.hivra_agents as agent on agent.id = activity.computer_id
    join public.hivra_managed_gvisor_bindings as binding on binding.computer_id = agent.id and binding.customer_id = agent.user_id
    where agent.user_id = p_customer and agent.deployment_mode = 'hivra-managed'
      and agent.computer_substrate = 'gvisor' and agent.type = 'linux-terminal' and agent.computer_profile = 'linux-terminal'
      and agent.status = 'running' and agent.desired_state = 'running' and agent.operation_id is null
      and binding.operator_id = p_operator and binding.connection_id = p_connection
      and binding.active_target_id = p_target and binding.target_id = p_target and binding.connection_revision = p_revision
      and activity.last_activity_at <= cutoff
      and (
        activity.command_claim_id is null
        or activity.command_claimed_at is null
        or activity.command_claimed_at <= cutoff
      )
      and not exists(select 1 from public.hivra_managed_gvisor_tier_handoffs where computer_id = agent.id)
      and not exists(select 1 from public.hivra_agent_events as event
        where event.agent_id = agent.id and event.user_id = p_customer and event.event = 'started' and event.created_at > cutoff)
    order by activity.last_activity_at, agent.id limit 1 for update of agent;
  if not found then return null; end if;
  return public.claim_hivra_managed_gvisor_lifecycle(p_customer, candidate, 'stop');
end $$;

revoke all on function public.claim_hivra_managed_gvisor_pilot_command(text, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.release_hivra_managed_gvisor_pilot_command(text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.claim_hivra_managed_gvisor_pilot_idle_stop(text, text, uuid, uuid, bigint, timestamptz) from public, anon, authenticated;

grant execute on function public.claim_hivra_managed_gvisor_pilot_command(text, uuid, timestamptz) to service_role;
grant execute on function public.release_hivra_managed_gvisor_pilot_command(text, uuid, uuid) to service_role;
grant execute on function public.claim_hivra_managed_gvisor_pilot_idle_stop(text, text, uuid, uuid, bigint, timestamptz) to service_role;

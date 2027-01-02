-- Slice 3 (#2047): Add monotonic, write-throttled last_activity_at tracking to
-- public.hivra_agents for real Day-1+ retention on Hivra-lane agents and
-- sandboxes without breaking managed gVisor immutability or tier-handoff guards.
--
-- 1. Add nullable public.hivra_agents.last_activity_at timestamptz + partial index.
-- 2. Extend public.guard_hivra_managed_gvisor_reservation() and sibling
--    public.guard_hivra_gvisor_tier_handoff() so monotonic finite
--    last_activity_at-only updates on non-deleted managed gVisor rows succeed
--    without throwing Postgres 55000, while keeping every compute, binding,
--    and lifecycle column strictly immutable.
-- 3. On schemas that define public.record_holder_vm_cycle_activity(), guard
--    last_activity_at-only updates on non-running holder rows so they never
--    poison holder_admissions.last_holder_vm_active_at.
-- 4. Add public.touch_hivra_agent_last_activity(uuid, text, timestamptz, integer)
--    for atomic, owner-scoped, monotonic, clock-skew-bounded, >15m-throttled
--    activity stamping that safely absorbs guard SQLSTATEs (55000/P0059/P0060/P0057).
-- 5. Update public.hivra_record_agent_activity(...) to stamp last_activity_at
--    only when p_reachable is true AND at least one active hour was recorded
--    (never on idle/quiet, unreachable, or late readings).
--
-- Strictly additive & idempotent. Service-role only.

set local lock_timeout = '2s';

alter table public.hivra_agents
  add column if not exists last_activity_at timestamptz;

create index if not exists hivra_agents_last_activity_at_idx
  on public.hivra_agents (last_activity_at)
  where last_activity_at is not null;

comment on column public.hivra_agents.last_activity_at is
  'Monotonic, write-throttled timestamp of real owner or agent activity (never bumped by bare liveness pings). Used by conversion-funnel retention and engaged-free-pool queries.';

create or replace function public.guard_hivra_managed_gvisor_reservation()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    perform 1 from public.hivra_managed_gvisor_bindings b
      where b.computer_id = new.id and b.customer_id = new.user_id and b.cancelled_at is null
        and b.provision_operation_id = new.operation_id and new.status = 'provisioning';
    if not found then
      raise exception 'managed gVisor reservation requires its exact customer binding and operation' using errcode = '23514';
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    -- Allow monotonic finite last_activity_at-only updates on non-deleted managed gVisor rows.
    if old.status <> 'deleted'
      and new.last_activity_at is not null
      and isfinite(new.last_activity_at)
      and (old.last_activity_at is null or new.last_activity_at >= old.last_activity_at)
      and (to_jsonb(new) - array['last_activity_at'])
        = (to_jsonb(old) - array['last_activity_at'])
      and exists (select 1 from public.hivra_managed_gvisor_bindings b
        where b.computer_id = old.id and b.customer_id = old.user_id)
    then return new; end if;

    -- Preserve one-time stamping of Sandbox REST API v2 attributes on non-deleted rows
    -- using JSONB field inspection so this function remains portable across OSS & Cloud.
    if old.status <> 'deleted'
      and coalesce(jsonb_typeof(to_jsonb(old)->'idle_timeout_seconds') = 'null', true)
      and coalesce(jsonb_typeof(to_jsonb(old)->'public_metadata') = 'null', true)
      and coalesce(jsonb_typeof(to_jsonb(old)->'sandbox_preset') = 'null', true)
      and coalesce(jsonb_typeof(to_jsonb(old)->'sandbox_boot_ms') = 'null', true)
      and coalesce(jsonb_typeof(to_jsonb(old)->'sandbox_warm_pool_hit') = 'null', true)
      and coalesce(jsonb_typeof(to_jsonb(old)->'sandbox_exposed_ports') = 'null', true)
      and coalesce(jsonb_typeof(to_jsonb(old)->'sandbox_repo_config') = 'null', true)
      and (to_jsonb(new) - array[
          'idle_timeout_seconds',
          'public_metadata',
          'sandbox_preset',
          'sandbox_boot_ms',
          'sandbox_warm_pool_hit',
          'sandbox_exposed_ports',
          'sandbox_repo_config'
        ])
        = (to_jsonb(old) - array[
          'idle_timeout_seconds',
          'public_metadata',
          'sandbox_preset',
          'sandbox_boot_ms',
          'sandbox_warm_pool_hit',
          'sandbox_exposed_ports',
          'sandbox_repo_config'
        ])
      and exists (select 1 from public.hivra_managed_gvisor_bindings b
        where b.computer_id = old.id and b.customer_id = old.user_id)
    then return new; end if;

    if old.status in ('running', 'stopped')
      and (to_jsonb(new) - array['status', 'desired_state', 'operation_id', 'operation_kind', 'operation_started_at', 'operation_payload'])
        = (to_jsonb(old) - array['status', 'desired_state', 'operation_id', 'operation_kind', 'operation_started_at', 'operation_payload'])
      and exists (select 1 from public.hivra_managed_gvisor_bindings b
        where b.computer_id = old.id and b.customer_id = old.user_id and b.running_receipt is not null
          and (
            (old.operation_id is null and new.status = old.status and new.operation_id = b.lifecycle_operation_id
              and new.operation_kind = b.lifecycle_action and b.lifecycle_receipt is null)
            or (old.operation_id = b.lifecycle_operation_id and old.operation_kind = b.lifecycle_action
              and new.operation_id is null and b.lifecycle_receipt is not null
              and new.status = case b.lifecycle_receipt->>'state' when 'absent' then 'deleted' else b.lifecycle_receipt->>'state' end)
          ))
    then return new; end if;

    if old.status = 'provisioning' and old.operation_kind = 'provision'
      and new.status = 'running' and new.operation_id is null
      and (to_jsonb(new) - array['status', 'operation_id', 'operation_kind', 'operation_started_at', 'operation_payload', 'provisioned_at'])
        = (to_jsonb(old) - array['status', 'operation_id', 'operation_kind', 'operation_started_at', 'operation_payload', 'provisioned_at'])
      and exists (select 1 from public.hivra_managed_gvisor_bindings b where b.computer_id = old.id
        and b.customer_id = old.user_id and b.provision_operation_id = old.operation_id and b.running_receipt is not null)
    then return new; end if;

    if old.status = 'provisioning' and old.operation_kind = 'provision'
      and new.status = 'deleted' and new.desired_state = 'deleted'
      and new.operation_id is null and new.operation_kind is null
      and new.operation_started_at is null and new.operation_payload is null
      and (to_jsonb(new) - array['status', 'desired_state', 'operation_id', 'operation_kind',
          'operation_started_at', 'operation_payload'])
        = (to_jsonb(old) - array['status', 'desired_state', 'operation_id', 'operation_kind',
          'operation_started_at', 'operation_payload'])
      and exists (select 1 from public.hivra_managed_gvisor_bindings b where b.computer_id = old.id
        and b.customer_id = old.user_id and b.provision_operation_id = old.operation_id and (b.cancelled_at is not null or b.absence_receipt is not null))
    then return new; end if;
  end if;
  raise exception 'managed gVisor reservation is immutable pending lifecycle support' using errcode = '55000';
end $$;

revoke all on function public.guard_hivra_managed_gvisor_reservation()
  from public, anon, authenticated, service_role;

create or replace function public.guard_hivra_gvisor_tier_handoff()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  guarded_computer uuid;
  handoff public.hivra_managed_gvisor_tier_handoffs%rowtype;
begin
  if tg_table_name = 'hivra_agents' then
    guarded_computer := old.id;
  else
    guarded_computer := old.computer_id;
  end if;
  select * into handoff from public.hivra_managed_gvisor_tier_handoffs where computer_id = guarded_computer;
  if not found then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  -- Allow monotonic finite last_activity_at-only updates on active tier-handed-off
  -- managed gVisor rows while keeping every other column strictly immutable.
  -- Nest the hivra_agents check in its own IF so PostgreSQL does not resolve
  -- hivra_agents-only OLD/NEW fields when this trigger fires on hivra_managed_gvisor_bindings.
  if tg_op = 'UPDATE' and tg_table_name = 'hivra_agents' then
    if handoff.phase in ('running', 'sleeping')
      and old.status <> 'deleted'
      and new.last_activity_at is not null
      and isfinite(new.last_activity_at)
      and (old.last_activity_at is null or new.last_activity_at >= old.last_activity_at)
      and (to_jsonb(new) - array['last_activity_at'])
        = (to_jsonb(old) - array['last_activity_at'])
    then
      return new;
    end if;
  end if;
  if tg_op = 'UPDATE' and handoff.phase = 'retired' then
    if tg_table_name = 'hivra_agents' then
      if old.status = 'running' and (
        (old.operation_id is null and new.operation_id = handoff.generation and new.operation_kind = 'delete'
          and new.status = 'running' and new.desired_state = 'deleted')
        or (old.operation_id = handoff.generation and old.operation_kind = 'delete' and new.operation_id is null
          and new.status = 'deleted' and new.desired_state = 'deleted')
      ) then return new; end if;
    elsif old.active_target_id = handoff.source_target_id and new.lifecycle_operation_id = handoff.generation
      and new.lifecycle_action = 'delete'
      and (
        (old.lifecycle_operation_id is distinct from handoff.generation and new.lifecycle_receipt is null
          and new.active_target_id = old.active_target_id)
        or (old.lifecycle_operation_id = handoff.generation and old.lifecycle_action = 'delete'
          and old.lifecycle_receipt is null and new.active_target_id is null
          and new.lifecycle_receipt = jsonb_build_object(
            'version', 1, 'state', 'absent', 'computerId', handoff.computer_id, 'sandboxId', handoff.source_sandbox_id))
      )
    then return new; end if;
  end if;
  raise exception 'legacy managed gVisor mutation refused for a tier handoff' using errcode = '55000';
end $$;

revoke all on function public.guard_hivra_gvisor_tier_handoff()
  from public, anon, authenticated, service_role;

-- Portable Cloud-only guard: skip bumping holder_admissions.last_holder_vm_active_at
-- when an UPDATE on a non-running hivra_agents row touches ONLY last_activity_at.
do $holder_guard$
begin
  if to_regprocedure('public.record_holder_vm_cycle_activity()') is not null
     and to_regclass('public.holder_admissions') is not null
  then
    execute $fn$
      create or replace function public.record_holder_vm_cycle_activity()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
      as $$
      declare
        v_user_id text := null;
        v_now timestamptz := clock_timestamp();
      begin
        if tg_table_name = 'hivra_agents' then
          if tg_op = 'INSERT' then
            if new.deployment_mode = 'hivra-managed'
               and new.seat_funding = 'holder'
               and coalesce(new.status, '') <> 'deleted'
            then
              v_user_id := new.user_id;
            end if;
          elsif tg_op = 'UPDATE' then
            if coalesce(old.status, '') <> 'running'
               and coalesce(new.status, '') <> 'running'
               and (to_jsonb(new) - array['last_activity_at'])
                 = (to_jsonb(old) - array['last_activity_at'])
            then
              return new;
            end if;
            if (
                 new.deployment_mode = 'hivra-managed'
                 and new.seat_funding = 'holder'
                 and coalesce(new.status, '') <> 'deleted'
               )
               or (
                 old.deployment_mode = 'hivra-managed'
                 and old.seat_funding = 'holder'
                 and coalesce(old.status, '') <> 'deleted'
               )
            then
              v_user_id := coalesce(new.user_id, old.user_id);
            end if;
          elsif tg_op = 'DELETE' then
            if old.deployment_mode = 'hivra-managed'
               and old.seat_funding = 'holder'
               and coalesce(old.status, '') <> 'deleted'
            then
              v_user_id := old.user_id;
            end if;
          end if;
        elsif tg_table_name = 'hermes_instances' then
          if tg_op = 'INSERT' then
            if new.seat_funding = 'holder'
               and new.deleted_at is null
               and coalesce(new.status, '') <> 'deleted'
            then
              v_user_id := new.user_id;
            end if;
          elsif tg_op = 'UPDATE' then
            if (
                 new.seat_funding = 'holder'
                 and new.deleted_at is null
                 and coalesce(new.status, '') <> 'deleted'
               )
               or (
                 old.seat_funding = 'holder'
                 and old.deleted_at is null
                 and coalesce(old.status, '') <> 'deleted'
               )
            then
              v_user_id := coalesce(new.user_id, old.user_id);
            end if;
          elsif tg_op = 'DELETE' then
            if old.seat_funding = 'holder'
               and old.deleted_at is null
               and coalesce(old.status, '') <> 'deleted'
            then
              v_user_id := old.user_id;
            end if;
          end if;
        end if;

        if v_user_id is not null and length(btrim(v_user_id)) > 0 then
          update public.holder_admissions
             set last_holder_vm_active_at = greatest(
                   coalesce(last_holder_vm_active_at, '-infinity'::timestamptz),
                   v_now
                 )
           where user_id = v_user_id;
        end if;

        if tg_op = 'DELETE' then
          return old;
        end if;
        return new;
      end;
      $$;
    $fn$;
    execute 'revoke all on function public.record_holder_vm_cycle_activity() from public, anon, authenticated, service_role';
  end if;
end;
$holder_guard$;

create or replace function public.touch_hivra_agent_last_activity(
  p_agent_id         uuid,
  p_user_id          text,
  p_activity_at      timestamptz default clock_timestamp(),
  p_throttle_seconds integer default 900
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_at timestamptz := coalesce(p_activity_at, v_now);
  v_throttle interval := make_interval(secs => greatest(0, coalesce(p_throttle_seconds, 900)));
begin
  if p_agent_id is null
     or p_user_id is null
     or length(btrim(p_user_id)) = 0
     or not isfinite(v_at)
     or v_at > v_now + interval '5 minutes'
  then
    return false;
  end if;

  begin
    update public.hivra_agents
       set last_activity_at = v_at
     where id = p_agent_id
       and user_id = p_user_id
       and status <> 'deleted'
       and (
         last_activity_at is null
         or (
           v_at > last_activity_at
           and (v_at - last_activity_at) > v_throttle
         )
       );
    return found;
  exception
    when sqlstate '55000' or sqlstate 'P0059' or sqlstate 'P0060' or sqlstate 'P0057' then
      -- Active KVM/gVisor handoff guards (55000), managed writer-drain fences
      -- (P0059), Canary QA owner fences (P0060), or holder seat-funding guards
      -- (P0057) must never fail or roll back best-effort activity recording.
      return false;
  end;
end;
$$;

revoke all on function public.touch_hivra_agent_last_activity(uuid, text, timestamptz, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.touch_hivra_agent_last_activity(uuid, text, timestamptz, integer)
  to service_role;

comment on function public.touch_hivra_agent_last_activity(uuid, text, timestamptz, integer) is
  'Owner-scoped, strictly monotonic, clock-skew-bounded, write-throttled (default >15m stale) update of public.hivra_agents.last_activity_at for non-deleted rows. Service role only.';

create or replace function public.hivra_record_agent_activity(
  p_agent_id          uuid,
  p_user_id           text,
  p_agent_type        text,
  p_observed_at       timestamptz,
  p_reachable         boolean,
  p_boot_id           text default null,
  p_app_last_used_at  timestamptz default null,
  p_last_reply_at     timestamptz default null,
  p_last_used_at      timestamptz default null,
  p_open_connections  integer default null,
  p_active_runs       integer default null,
  p_terminal_attached boolean default null,
  p_used_hours        timestamptz[] default '{}'
)
returns void
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_reachable then
    insert into public.hivra_agent_activity as a (
      agent_id, user_id, observed_at, reachable, boot_id, app_last_used_at, last_reply_at,
      last_used_at, open_connections, active_runs, terminal_attached, updated_at
    ) values (
      p_agent_id, p_user_id, p_observed_at, true, p_boot_id, p_app_last_used_at, p_last_reply_at,
      p_last_used_at, p_open_connections, p_active_runs, p_terminal_attached, now()
    )
    on conflict (agent_id) do update
      set user_id = excluded.user_id,
          observed_at = excluded.observed_at,
          reachable = true,
          boot_id = excluded.boot_id,
          app_last_used_at = excluded.app_last_used_at,
          last_reply_at = excluded.last_reply_at,
          -- The last known use never moves backwards.
          last_used_at = greatest(a.last_used_at, excluded.last_used_at),
          open_connections = excluded.open_connections,
          active_runs = excluded.active_runs,
          terminal_attached = excluded.terminal_attached,
          updated_at = now()
      where a.observed_at <= excluded.observed_at;
    if not found then
      -- A newer reading is already stored; this one arrived late and is dropped.
      return;
    end if;

    insert into public.hivra_agent_activity_hours as h (agent_id, hour, user_id, agent_type, samples, active_samples)
    values (p_agent_id, date_trunc('hour', p_observed_at), p_user_id, p_agent_type, 1, 0)
    on conflict (agent_id, hour) do update set samples = h.samples + 1;

    insert into public.hivra_agent_activity_hours as h (agent_id, hour, user_id, agent_type, samples, active_samples)
    select p_agent_id, used.hour, p_user_id, p_agent_type, 0, 1
      from (select distinct date_trunc('hour', t) as hour from unnest(coalesce(p_used_hours, '{}')) as t where t is not null) used
    on conflict (agent_id, hour) do update set active_samples = h.active_samples + 1;

    -- Stamp hivra_agents.last_activity_at strictly on active=true samples (at least
    -- one real active hour observed), never on idle/quiet polls.
    if exists (
      select 1
        from unnest(coalesce(p_used_hours, '{}')) as t
       where t is not null
    ) then
      perform public.touch_hivra_agent_last_activity(
        p_agent_id,
        p_user_id,
        coalesce(p_last_used_at, p_observed_at)
      );
    end if;
  else
    -- Unreachable: keep what was last read, note only that this reading failed.
    insert into public.hivra_agent_activity as a (agent_id, user_id, observed_at, reachable, updated_at)
    values (p_agent_id, p_user_id, p_observed_at, false, now())
    on conflict (agent_id) do update
      set observed_at = excluded.observed_at, reachable = false, updated_at = now()
      where a.observed_at <= excluded.observed_at;
  end if;
end;
$$;

revoke all on function public.hivra_record_agent_activity(uuid, text, text, timestamptz, boolean, text, timestamptz, timestamptz, timestamptz, integer, integer, boolean, timestamptz[])
  from public, anon, authenticated, service_role;
grant execute on function public.hivra_record_agent_activity(uuid, text, text, timestamptz, boolean, text, timestamptz, timestamptz, timestamptz, integer, integer, boolean, timestamptz[])
  to service_role;

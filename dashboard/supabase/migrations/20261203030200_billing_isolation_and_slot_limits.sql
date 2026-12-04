-- Scope billing reconciliation and Hivra agent slot/compute accounting to live
-- hermesos rows so separately-billed workspace_cloud rows and soft-deleted /
-- cold-archived rows are never mutated or double-counted.
--
-- Based on 20261028200000_remove_token_base_tier.sql (no token_base tier),
-- 20260925100000_hivra_agent_slot_limit.sql, and 20261125040000_durable_proxmox_placement.sql.
-- Rerun-safe.

create or replace function public.reconcile_stale_subscription_state_to_free(
  p_user_id text,
  p_observed_plan text,
  p_observed_status text,
  p_observed_stripe_subscription_id text,
  p_observed_updated_at timestamptz,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_sub public.hermes_subscriptions%rowtype;
  v_yearly_tier text;
  v_token_tier text;
  v_target_tier text := 'credit_base';
  v_cpu_limit numeric := 0.5;
  v_ram_limit integer := 1024;
  v_instances_updated integer := 0;
  v_instances_changed integer := 0;
begin
  if p_user_id is null or btrim(p_user_id) = '' then
    return jsonb_build_object(
      'subscription_updated', false,
      'reason', 'missing_user_id',
      'instances_updated', 0,
      'instances_changed', 0,
      'target_tier', null
    );
  end if;

  select *
    into v_sub
  from public.hermes_subscriptions
  where user_id = p_user_id
  for update;

  if not found then
    return jsonb_build_object(
      'subscription_updated', false,
      'reason', 'missing_subscription',
      'instances_updated', 0,
      'instances_changed', 0,
      'target_tier', null
    );
  end if;

  if v_sub.plan is distinct from p_observed_plan
    or v_sub.status is distinct from p_observed_status
    or v_sub.stripe_subscription_id is distinct from p_observed_stripe_subscription_id
    or v_sub.updated_at is distinct from p_observed_updated_at
  then
    return jsonb_build_object(
      'subscription_updated', false,
      'reason', 'stale_observed_subscription',
      'instances_updated', 0,
      'instances_changed', 0,
      'target_tier', null
    );
  end if;

  update public.hermes_subscriptions
  set
    stripe_subscription_id = null,
    plan = 'free',
    status = 'active',
    instance_limit = 1,
    total_cpu_budget = 0.5,
    total_ram_budget = 1024,
    current_period_start = p_now,
    current_period_end = null,
    grace_period_ends_at = null,
    updated_at = p_now
  where user_id = p_user_id;

  select tier
    into v_yearly_tier
  from public.yearly_token_subscriptions
  where user_id = p_user_id
    and status in ('active', 'grace')
  order by
    case tier when 'power' then 2 when 'pro' then 1 else 0 end desc,
    expires_at desc,
    paid_at desc
  limit 1;

  if v_yearly_tier = 'power' then
    v_target_tier := 'fleet';
    v_cpu_limit := 4;
    v_ram_limit := 8192;
  elsif v_yearly_tier = 'pro' then
    v_target_tier := 'operator';
    v_cpu_limit := 2;
    v_ram_limit := 4096;
  else
    select case
      when exists (
        select 1
        from public.token_tier_qualifications
        where user_id = p_user_id
          and tier = 'power'
          and currently_eligible = true
          and public.token_tier_row_counts_for_user(p_user_id, token_key, p_now)
      ) then 'power'
      when exists (
        select 1
        from public.token_tier_qualifications
        where user_id = p_user_id
          and tier = 'pro'
          and currently_eligible = true
          and public.token_tier_row_counts_for_user(p_user_id, token_key, p_now)
      ) then 'pro'
      else null
    end
      into v_token_tier;

    if v_token_tier = 'power' then
      v_target_tier := 'fleet';
      v_cpu_limit := 4;
      v_ram_limit := 8192;
    elsif v_token_tier = 'pro' then
      v_target_tier := 'operator';
      v_cpu_limit := 2;
      v_ram_limit := 4096;
    end if;
  end if;

  with candidates as (
    select id
    from public.hermes_instances
    where user_id = p_user_id
      and product_surface = 'hermesos'
      and deleted_at is null
      and status not in ('deleted', 'scheduled_for_deletion')
      and coalesce(lifecycle_state, 'active') not in ('deleted', 'cold_archived', 'pending_deletion', 'archiving', 'restoring')
  ), changed as (
    select id
    from public.hermes_instances
    where user_id = p_user_id
      and product_surface = 'hermesos'
      and deleted_at is null
      and status not in ('deleted', 'scheduled_for_deletion')
      and coalesce(lifecycle_state, 'active') not in ('deleted', 'cold_archived', 'pending_deletion', 'archiving', 'restoring')
      and (
        resource_tier is distinct from v_target_tier
        or cpu_limit is distinct from v_cpu_limit
        or ram_limit is distinct from v_ram_limit
      )
  ), update_instances as (
    update public.hermes_instances inst
    set
      resource_tier = v_target_tier,
      cpu_limit = v_cpu_limit,
      ram_limit = v_ram_limit,
      tier_change_pending = case
        when inst.id in (select id from changed) then true
        else inst.tier_change_pending
      end,
      updated_at = p_now
    where inst.id in (select id from candidates)
    returning inst.id
  )
  select
    (select count(*) from update_instances),
    (select count(*) from changed)
  into v_instances_updated, v_instances_changed;

  return jsonb_build_object(
    'subscription_updated', true,
    'reason', 'reconciled',
    'instances_updated', v_instances_updated,
    'instances_changed', v_instances_changed,
    'target_tier', v_target_tier
  );
end;
$$;

revoke all on function public.reconcile_stale_subscription_state_to_free(
  text, text, text, text, timestamptz, timestamptz
) from public, anon, authenticated;
grant execute on function public.reconcile_stale_subscription_state_to_free(
  text, text, text, text, timestamptz, timestamptz
) to service_role;

create or replace function public.hivra_owner_agent_slot_count(p_owner text)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  select (
    (select count(*) from public.hivra_agents a
      where a.user_id = p_owner
        and a.deployment_mode = 'hivra-managed'
        and a.status in ('provisioning', 'running', 'stopped'))
    + (select count(*) from public.hermes_instances h
      where h.user_id = p_owner
        and h.product_surface = 'hermesos'
        and h.deleted_at is null
        and h.status in ('provisioning', 'running', 'stopped')
        and coalesce(h.lifecycle_state, 'active') not in ('deleted', 'cold_archived', 'pending_deletion'))
    + (select count(*) from public.hivra_agent_attachments p
      join public.hivra_agents c on c.id = p.source_id and c.user_id = p.user_id
      where p.user_id = p_owner
        and p.phase in ('claimed', 'dispatched', 'attached')
        and c.deployment_mode = 'hivra-managed')
  )::integer;
$$;

create or replace function public.hivra_owner_compute_usage(p_owner text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  select jsonb_build_object(
    'active_slots', public.hivra_owner_agent_slot_count(p_owner),
    'total_cpu', coalesce((
      select sum(coalesce(a.cpu, 0))::numeric
      from public.hivra_agents a
      where a.user_id = p_owner
        and a.deployment_mode = 'hivra-managed'
        and a.status in ('provisioning', 'running', 'stopped')
        and coalesce(a.type, '') <> 'aeon'
    ), 0) + coalesce((
      select sum(coalesce(h.cpu_limit, 0))::numeric
      from public.hermes_instances h
      where h.user_id = p_owner
        and h.product_surface = 'hermesos'
        and h.deleted_at is null
        and h.status in ('provisioning', 'running', 'stopped')
        and coalesce(h.lifecycle_state, 'active') not in ('deleted', 'cold_archived', 'pending_deletion')
    ), 0),
    'total_ram_mb', coalesce((
      select sum(coalesce(a.ram, 0) * 1024)::integer
      from public.hivra_agents a
      where a.user_id = p_owner
        and a.deployment_mode = 'hivra-managed'
        and a.status in ('provisioning', 'running', 'stopped')
        and coalesce(a.type, '') <> 'aeon'
    ), 0) + coalesce((
      select sum(coalesce(h.ram_limit, 0))::integer
      from public.hermes_instances h
      where h.user_id = p_owner
        and h.product_surface = 'hermesos'
        and h.deleted_at is null
        and h.status in ('provisioning', 'running', 'stopped')
        and coalesce(h.lifecycle_state, 'active') not in ('deleted', 'cold_archived', 'pending_deletion')
    ), 0)
  );
$$;

create or replace function public.insert_hivra_managed_agent_with_budget(
  p_row jsonb,
  p_agent_limit integer,
  p_cpu_budget numeric,
  p_ram_budget_mb integer,
  p_cpu_overcommit_ratio numeric default null,
  p_skip_sleep boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_owner text;
  v_usage jsonb;
  v_slots integer;
  v_used_cpu numeric;
  v_used_ram integer;
  v_req_cpu numeric;
  v_req_ram integer;
  v_pool_exempt boolean;
begin
  if jsonb_typeof(p_row) is distinct from 'object'
    or jsonb_typeof(p_row->'user_id') is distinct from 'string'
    or p_row->>'deployment_mode' is distinct from 'hivra-managed'
  then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_owner := p_row->>'user_id';
  if nullif(p_row->>'proxmox_host', '') is not null then
    perform pg_advisory_xact_lock(hashtextextended('holder-admissions-v1', 0));
  end if;
  perform public.lock_hivra_owner_agent_slots(v_owner);
  v_usage := public.hivra_owner_compute_usage(v_owner);
  v_slots := (v_usage->>'active_slots')::integer;
  v_used_cpu := (v_usage->>'total_cpu')::numeric;
  v_used_ram := (v_usage->>'total_ram_mb')::integer;
  v_pool_exempt := coalesce(p_row->>'type', '') = 'aeon';
  v_req_cpu := case when v_pool_exempt then 0 else coalesce((p_row->>'cpu')::numeric, 0) end;
  v_req_ram := case when v_pool_exempt then 0 else coalesce((p_row->>'ram')::integer, 0) * 1024 end;

  if v_slots >= p_agent_limit then
    return jsonb_build_object('status', 'plan_agent_limit', 'activeCount', v_slots, 'limit', p_agent_limit);
  end if;
  if p_cpu_budget is not null and v_used_cpu + v_req_cpu > p_cpu_budget then
    return jsonb_build_object('status', 'plan_cpu_limit', 'usedCpu', v_used_cpu, 'requestedCpu', v_req_cpu, 'budgetCpu', p_cpu_budget);
  end if;
  if p_ram_budget_mb is not null and v_used_ram + v_req_ram > p_ram_budget_mb then
    return jsonb_build_object('status', 'plan_ram_limit', 'usedRamMb', v_used_ram, 'requestedRamMb', v_req_ram, 'budgetRamMb', p_ram_budget_mb);
  end if;
  return public.insert_hivra_managed_agent(p_row, p_agent_limit, p_cpu_overcommit_ratio, p_skip_sleep);
end;
$$;

revoke all on function public.hivra_owner_agent_slot_count(text),
  public.hivra_owner_compute_usage(text),
  public.insert_hivra_managed_agent_with_budget(jsonb, integer, numeric, integer, numeric, boolean)
  from public, anon, authenticated;
grant execute on function public.hivra_owner_agent_slot_count(text),
  public.hivra_owner_compute_usage(text),
  public.insert_hivra_managed_agent_with_budget(jsonb, integer, numeric, integer, numeric, boolean)
  to service_role;

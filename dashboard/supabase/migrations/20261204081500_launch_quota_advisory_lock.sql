-- Atomic launch quota enforcement on public.hermes_instances.
--
-- Acquires a per-owner transaction-scoped advisory lock before counting active
-- instances and enforcing subscriptions.instance_limit so concurrent launch
-- requests cannot race past the plan's slot quota.
--
-- Rerun-safe (idempotent).

create or replace function public.enforce_hermes_instance_launch_quota()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_surface text;
  v_sub_plan text;
  v_limit integer;
  v_alt_limit integer;
  v_active_count integer := 0;
  v_hivra_agents_count integer := 0;
  v_hivra_attach_count integer := 0;
begin
  if new.user_id is null or btrim(new.user_id) = '' then
    return new;
  end if;

  -- Non-active rows (deleted, failed, error, scheduled_for_deletion, archived)
  -- do not consume an active launch slot.
  if new.deleted_at is not null
    or coalesce(new.status, 'provisioning') in ('deleted', 'error', 'failed', 'scheduled_for_deletion')
    or coalesce(new.lifecycle_state, 'active') in ('deleted', 'cold_archived', 'pending_deletion')
  then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtext('user_launch_quota:' || new.user_id));

  v_surface := coalesce(new.product_surface, 'hermesos');

  if v_surface = 'workspace_cloud' then
    if to_regclass('public.workspace_cloud_subscriptions') is not null then
      execute $q$
        select instance_limit
        from public.workspace_cloud_subscriptions
        where user_id = $1
          and status in ('active', 'past_due', 'trialing')
        limit 1
      $q$ into v_limit using new.user_id;
    end if;

    if v_limit is null or v_limit <= 0 then
      return new;
    end if;

    select count(*)::integer
      into v_active_count
    from public.hermes_instances h
    where h.user_id = new.user_id
      and coalesce(h.product_surface, 'hermesos') = 'workspace_cloud'
      and h.deleted_at is null
      and coalesce(h.status, 'provisioning') not in ('deleted', 'error', 'failed', 'scheduled_for_deletion')
      and coalesce(h.lifecycle_state, 'active') not in ('deleted', 'cold_archived', 'pending_deletion');

    if v_active_count >= v_limit then
      raise exception 'launch_quota_exceeded: instance_limit (%) reached for user %', v_limit, new.user_id
        using errcode = 'P0001';
    end if;

    return new;
  end if;

  -- Serialize with hivra_agents slot writers on the shared hermesos lane.
  perform pg_advisory_xact_lock(hashtextextended('hivra-agent-slots-v1:' || new.user_id, 0));

  if to_regclass('public.hermes_subscriptions') is not null then
    execute $q$
      select plan, instance_limit
      from public.hermes_subscriptions
      where user_id = $1
        and status in ('active', 'past_due', 'trialing')
        and (status <> 'past_due' or grace_period_ends_at is null or grace_period_ends_at > now())
      limit 1
    $q$ into v_sub_plan, v_limit using new.user_id;
  end if;

  -- Do not block admin/seed/test inserts when no finite positive subscription limit exists.
  if v_limit is null or v_limit <= 0 then
    return new;
  end if;

  -- A free fallback row in hermes_subscriptions must not cap users who also hold
  -- an active parallel entitlement (Apple IAP, yearly token, or token-tier).
  if v_sub_plan = 'free' then
    if to_regclass('public.apple_iap_subscriptions') is not null then
      execute $q$
        select case plan
          when 'command' then 40
          when 'fleet' then 16
          when 'operator' then 8
          else null
        end
        from public.apple_iap_subscriptions
        where user_id = $1
          and status in ('active', 'trialing', 'grace_period')
        limit 1
      $q$ into v_alt_limit using new.user_id;
      if v_alt_limit is not null then
        v_limit := greatest(v_limit, v_alt_limit);
      end if;
    end if;

    if to_regclass('public.yearly_token_subscriptions') is not null then
      execute $q$
        select case tier
          when 'power' then 16
          when 'pro' then 8
          else null
        end
        from public.yearly_token_subscriptions
        where user_id = $1
          and status in ('active', 'grace')
        order by case tier when 'power' then 2 when 'pro' then 1 else 0 end desc
        limit 1
      $q$ into v_alt_limit using new.user_id;
      if v_alt_limit is not null then
        v_limit := greatest(v_limit, v_alt_limit);
      end if;
    end if;

    if to_regclass('public.token_tier_qualifications') is not null then
      execute $q$
        select case
          when exists (
            select 1 from public.token_tier_qualifications
            where user_id = $1 and tier = 'power' and currently_eligible = true
          ) then 16
          when exists (
            select 1 from public.token_tier_qualifications
            where user_id = $1 and tier = 'pro' and currently_eligible = true
          ) then 8
          else null
        end
      $q$ into v_alt_limit using new.user_id;
      if v_alt_limit is not null then
        v_limit := greatest(v_limit, v_alt_limit);
      end if;
    end if;
  end if;

  select count(*)::integer
    into v_active_count
  from public.hermes_instances h
  where h.user_id = new.user_id
    and coalesce(h.product_surface, 'hermesos') = 'hermesos'
    and h.deleted_at is null
    and coalesce(h.status, 'provisioning') not in ('deleted', 'error', 'failed', 'scheduled_for_deletion')
    and coalesce(h.lifecycle_state, 'active') not in ('deleted', 'cold_archived', 'pending_deletion');

  if to_regclass('public.hivra_agents') is not null then
    execute $q$
      select count(*)::integer
      from public.hivra_agents a
      where a.user_id = $1
        and a.deployment_mode = 'hivra-managed'
        and a.status in ('provisioning', 'running', 'stopped')
    $q$ into v_hivra_agents_count using new.user_id;
  end if;

  if to_regclass('public.hivra_agent_attachments') is not null
    and to_regclass('public.hivra_agents') is not null
  then
    execute $q$
      select count(*)::integer
      from public.hivra_agent_attachments p
      join public.hivra_agents c on c.id = p.source_id and c.user_id = p.user_id
      where p.user_id = $1
        and p.phase in ('claimed', 'dispatched', 'attached')
        and c.deployment_mode = 'hivra-managed'
    $q$ into v_hivra_attach_count using new.user_id;
  end if;

  if (v_active_count + v_hivra_agents_count + v_hivra_attach_count) >= v_limit then
    raise exception 'launch_quota_exceeded: instance_limit (%) reached for user %', v_limit, new.user_id
      using errcode = 'P0001';
  end if;

  return new;
end;
$$;

drop trigger if exists enforce_hermes_instance_launch_quota_trg on public.hermes_instances;
create trigger enforce_hermes_instance_launch_quota_trg
  before insert on public.hermes_instances
  for each row
  execute function public.enforce_hermes_instance_launch_quota();

revoke all on function public.enforce_hermes_instance_launch_quota()
  from public, anon, authenticated, service_role;

comment on function public.enforce_hermes_instance_launch_quota() is
  'BEFORE INSERT trigger function on hermes_instances enforcing per-user instance_limit under a transaction-scoped advisory lock.';

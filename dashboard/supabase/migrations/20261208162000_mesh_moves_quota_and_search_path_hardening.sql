-- Hardening migration (Wave 14d):
-- 1. Close cross-principal message_id replay leak and hourly rate-limit TOCTOU race
--    in public.hivra_mesh_enqueue_message.
-- 2. Prevent acking expired queued messages or downgrading terminal answered/rejected
--    messages in public.hivra_mesh_ack_message.
-- 3. Prevent resurrecting terminal moves or regressing active moves in
--    public.hivra_moves_update_state.
-- 4. Add deterministic subscription ordering and missing 'command' holder tier (40)
--    in public.enforce_hermes_instance_launch_quota.
-- 5. Append pg_temp to all public SECURITY DEFINER functions whose search_path is
--    bare 'public' (preventing implicit pg_temp-first resolution, CWE-426).
-- 6. Ensure explicit PUBLIC/anon/authenticated table revokes on recent service-only tables.
--
-- Class: additive, idempotent on re-run.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. hivra_mesh_enqueue_message: ownership check + edge lock + conflict safety
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('public.hivra_mesh_messages') is not null then
    execute $fn$
      create or replace function public.hivra_mesh_enqueue_message(
        p_org_id uuid,
        p_message_id uuid,
        p_thread_id text,
        p_from_principal_id uuid,
        p_to_principal_id uuid,
        p_from_peer_id text,
        p_to_peer_id text,
        p_kind text,
        p_delivery_mode text,
        p_hop_depth integer,
        p_trace_id text,
        p_body_md text,
        p_artifacts jsonb default '[]'::jsonb,
        p_ttl_seconds integer default 900,
        p_max_per_hour integer default 60
      )
      returns public.hivra_mesh_messages
      language plpgsql
      security definer
      set search_path = pg_catalog, public, pg_temp
      as $body$
      declare
        v_existing public.hivra_mesh_messages;
        v_row public.hivra_mesh_messages;
        v_now timestamptz := clock_timestamp();
        v_ttl integer := greatest(60, least(coalesce(p_ttl_seconds, 900), 86400));
        v_recent_count integer;
      begin
        if p_hop_depth is null or p_hop_depth < 0 or p_hop_depth > 3 then
          raise exception 'hivra_mesh: hop_depth must be between 0 and 3' using errcode = 'HN422';
        end if;
        if p_body_md is null or char_length(btrim(p_body_md)) < 1 or char_length(p_body_md) > 8192 then
          raise exception 'hivra_mesh: message body must be 1..8192 chars' using errcode = 'HN422';
        end if;

        -- Serialize per-edge enqueues so hourly rate limits cannot be bypassed by concurrent bursts.
        perform pg_advisory_xact_lock(
          hashtextextended(
            'hivra-mesh-edge:' || p_org_id::text || ':' || p_from_principal_id::text || ':' || p_to_principal_id::text,
            0
          )
        );

        select * into v_existing
          from public.hivra_mesh_messages
         where org_id = p_org_id
           and message_id = p_message_id;

        if found then
          if v_existing.from_principal_id is distinct from p_from_principal_id
             or v_existing.to_principal_id is distinct from p_to_principal_id then
            raise exception 'hivra_mesh: message_id already belongs to another peer edge' using errcode = 'HN409';
          end if;
          return v_existing;
        end if;

        if coalesce(p_max_per_hour, 60) > 0 then
          select count(*) into v_recent_count
            from public.hivra_mesh_messages
           where org_id = p_org_id
             and from_principal_id = p_from_principal_id
             and to_principal_id = p_to_principal_id
             and created_at > v_now - interval '1 hour';

          if v_recent_count >= p_max_per_hour then
            raise exception 'hivra_mesh: hourly rate limit exceeded for peer edge' using errcode = 'HN429';
          end if;
        end if;

        insert into public.hivra_mesh_messages (
          org_id, message_id, thread_id, from_principal_id, to_principal_id,
          from_peer_id, to_peer_id, kind, delivery_mode, hop_depth, trace_id,
          body_md, artifacts, status, created_at, expires_at
        ) values (
          p_org_id, p_message_id, left(btrim(p_thread_id), 120),
          p_from_principal_id, p_to_principal_id,
          left(btrim(p_from_peer_id), 160), left(btrim(p_to_peer_id), 160),
          p_kind, p_delivery_mode, p_hop_depth, left(btrim(p_trace_id), 120),
          p_body_md, coalesce(p_artifacts, '[]'::jsonb), 'queued',
          v_now, v_now + make_interval(secs => v_ttl)
        )
        on conflict (org_id, message_id) do nothing
        returning * into v_row;

        if found then
          return v_row;
        end if;

        select * into v_existing
          from public.hivra_mesh_messages
         where org_id = p_org_id
           and message_id = p_message_id;

        if found then
          if v_existing.from_principal_id is distinct from p_from_principal_id
             or v_existing.to_principal_id is distinct from p_to_principal_id then
            raise exception 'hivra_mesh: message_id already belongs to another peer edge' using errcode = 'HN409';
          end if;
          return v_existing;
        end if;

        raise exception 'hivra_mesh: failed to enqueue message' using errcode = 'HN409';
      end;
      $body$;
    $fn$;

    revoke all on function
      public.hivra_mesh_enqueue_message(uuid, uuid, text, uuid, uuid, text, text, text, text, integer, text, text, jsonb, integer, integer)
      from public, anon, authenticated;
    grant execute on function
      public.hivra_mesh_enqueue_message(uuid, uuid, text, uuid, uuid, text, text, text, text, integer, text, text, jsonb, integer, integer)
      to service_role;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 2. hivra_mesh_ack_message: prevent expired-queued acks & terminal downgrades
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('public.hivra_mesh_messages') is not null then
    execute $fn$
      create or replace function public.hivra_mesh_ack_message(
        p_org_id uuid,
        p_message_id uuid,
        p_to_principal_id uuid,
        p_status text default 'delivered'
      )
      returns public.hivra_mesh_messages
      language plpgsql
      security definer
      set search_path = pg_catalog, public, pg_temp
      as $body$
      declare
        v_now timestamptz := clock_timestamp();
        v_existing public.hivra_mesh_messages;
        v_row public.hivra_mesh_messages;
      begin
        if p_status is null or p_status not in ('delivered', 'answered', 'rejected') then
          raise exception 'hivra_mesh: invalid ack status' using errcode = 'HN422';
        end if;

        select * into v_existing
          from public.hivra_mesh_messages
         where org_id = p_org_id
           and message_id = p_message_id
           and to_principal_id = p_to_principal_id
         for update;

        if not found then
          raise exception 'hivra_mesh: message not found' using errcode = 'HN404';
        end if;

        if v_existing.status = p_status then
          return v_existing;
        end if;

        if v_existing.status = 'expired'
           or (v_existing.status = 'queued' and v_existing.expires_at <= v_now) then
          raise exception 'hivra_mesh: message has expired' using errcode = 'HN409';
        end if;

        if v_existing.status in ('answered', 'rejected') then
          raise exception 'hivra_mesh: cannot change terminal message status from % to %', v_existing.status, p_status
            using errcode = 'HN409';
        end if;

        update public.hivra_mesh_messages
           set status = p_status,
               acked_at = coalesce(acked_at, v_now)
         where org_id = p_org_id
           and message_id = p_message_id
           and to_principal_id = p_to_principal_id
        returning * into v_row;

        return v_row;
      end;
      $body$;
    $fn$;

    revoke all on function
      public.hivra_mesh_ack_message(uuid, uuid, uuid, text)
      from public, anon, authenticated;
    grant execute on function
      public.hivra_mesh_ack_message(uuid, uuid, uuid, text)
      to service_role;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 3. hivra_moves_update_state: prevent terminal resurrection & active regressions
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('public.hivra_session_moves') is not null then
    execute $fn$
      create or replace function public.hivra_moves_update_state(
        p_org_id uuid,
        p_move_id uuid,
        p_state text,
        p_resume_command text default null,
        p_error_message text default null,
        p_purge_bundle boolean default false
      )
      returns public.hivra_session_moves
      language plpgsql
      security definer
      set search_path = pg_catalog, public, pg_temp
      as $body$
      declare
        v_now timestamptz := clock_timestamp();
        v_should_purge boolean := coalesce(p_purge_bundle, false) or p_state in ('active', 'failed', 'rolled_back');
        v_existing public.hivra_session_moves;
        v_row public.hivra_session_moves;
      begin
        if p_state is null or p_state not in (
          'preparing', 'syncing_workspace', 'transferring_session', 'resuming', 'active', 'failed', 'rolled_back'
        ) then
          raise exception 'hivra_moves: invalid move state' using errcode = 'HN422';
        end if;

        select * into v_existing
          from public.hivra_session_moves
         where org_id = p_org_id
           and move_id = p_move_id
         for update;

        if not found then
          raise exception 'hivra_moves: move not found' using errcode = 'HN404';
        end if;

        if v_existing.state <> p_state then
          if v_existing.state in ('failed', 'rolled_back') then
            raise exception 'hivra_moves: cannot transition terminal move from % to %', v_existing.state, p_state
              using errcode = 'HN409';
          end if;
          if v_existing.state = 'active' and p_state not in ('rolled_back', 'failed') then
            raise exception 'hivra_moves: cannot regress active move to %', p_state
              using errcode = 'HN409';
          end if;
        end if;

        update public.hivra_session_moves
           set state = p_state,
               resume_command = coalesce(p_resume_command, resume_command),
               error_message = coalesce(p_error_message, error_message),
               encrypted_bundle = case when v_should_purge then null else encrypted_bundle end,
               bundle_purged_at = case
                 when v_should_purge and bundle_purged_at is null and encrypted_bundle is not null then v_now
                 else bundle_purged_at
               end,
               updated_at = v_now
         where org_id = p_org_id
           and move_id = p_move_id
        returning * into v_row;

        return v_row;
      end;
      $body$;
    $fn$;

    revoke all on function
      public.hivra_moves_update_state(uuid, uuid, text, text, text, boolean)
      from public, anon, authenticated;
    grant execute on function
      public.hivra_moves_update_state(uuid, uuid, text, text, text, boolean)
      to service_role;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 4. enforce_hermes_instance_launch_quota: deterministic sub order + command tier
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('public.hermes_instances') is not null then
    execute $fn$
      create or replace function public.enforce_hermes_instance_launch_quota()
      returns trigger
      language plpgsql
      security definer
      set search_path = public, pg_temp
      as $body$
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
              order by case status when 'active' then 1 when 'trialing' then 2 else 3 end,
                       instance_limit desc nulls last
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

        perform pg_advisory_xact_lock(hashtextextended('hivra-agent-slots-v1:' || new.user_id, 0));

        if to_regclass('public.hermes_subscriptions') is not null then
          execute $q$
            select plan, instance_limit
            from public.hermes_subscriptions
            where user_id = $1
              and status in ('active', 'past_due', 'trialing')
              and (status <> 'past_due' or grace_period_ends_at is null or grace_period_ends_at > now())
            order by case status when 'active' then 1 when 'trialing' then 2 else 3 end,
                     instance_limit desc nulls last
            limit 1
          $q$ into v_sub_plan, v_limit using new.user_id;
        end if;

        if v_limit is null or v_limit <= 0 then
          return new;
        end if;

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
              order by case plan when 'command' then 3 when 'fleet' then 2 when 'operator' then 1 else 0 end desc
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
                  where user_id = $1 and tier = 'command' and currently_eligible = true
                ) then 40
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
      $body$;
    $fn$;

    revoke all on function public.enforce_hermes_instance_launch_quota()
      from public, anon, authenticated, service_role;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 5. Append pg_temp to every public SECURITY DEFINER function with bare
--    search_path = public (closes implicit pg_temp-first hijacking, CWE-426)
-- ---------------------------------------------------------------------------

do $$
declare
  v_fn record;
begin
  for v_fn in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prosecdef = true
       and p.prokind = 'f'
       and not exists (
         select 1
           from pg_depend d
          where d.classid = 'pg_proc'::regclass
            and d.objid = p.oid
            and d.deptype = 'e'
       )
       and pg_has_role(current_user, p.proowner, 'USAGE')
       and exists (
         select 1
           from unnest(coalesce(p.proconfig, array[]::text[])) cfg
          where lower(btrim(cfg)) in ('search_path=public', 'search_path="public"')
       )
  loop
    execute format('alter function %s set search_path = public, pg_temp', v_fn.sig);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- 6. Explicit PUBLIC/anon/authenticated revokes on recent service-only tables
-- ---------------------------------------------------------------------------

do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'self_host_panel_updates',
    'cloud_holder_qualifications',
    'cloud_starter_allowance_claims',
    'holder_box_inventory'
  ]
  loop
    if to_regclass('public.' || v_table) is not null then
      execute format('revoke all on table public.%I from public, anon, authenticated', v_table);
      execute format('grant select, insert, update, delete on table public.%I to service_role', v_table);
    end if;
  end loop;
end
$$;

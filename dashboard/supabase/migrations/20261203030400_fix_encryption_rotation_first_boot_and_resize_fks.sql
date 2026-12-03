-- Batch 4 (P0-15, P0-16, P1-14 item 5):
-- 1. Set transaction-local hivra.encryption_key_rewrap GUC inside
--    rotate_infrastructure_connection_secret and rewrap_encryption_surface_v2,
--    and honor it in first-boot triggers so ciphertext-only master-key rotation
--    never fails or revokes enrollments on idle/completed first-boot rows
--    (while still blocking active setup leases).
-- 2. Add connection_id indexes on infrastructure_first_boot_enrollments and
--    infrastructure_first_boot_operations.
-- 3. Drop ON DELETE NO ACTION FKs on hivra_provider_resize_operations(connection_id,
--    deployment_target_id) and block delete_infrastructure_connection ONLY while
--    a non-terminal resize operation exists for that connection.
-- Additive and idempotent.

create index if not exists infrastructure_first_boot_enrollments_connection_id_idx
  on public.infrastructure_first_boot_enrollments(connection_id);
create index if not exists infrastructure_first_boot_operations_connection_id_idx
  on public.infrastructure_first_boot_operations(connection_id);

create or replace function public.rotate_infrastructure_connection_secret(
  p_connection_id uuid,
  p_expected_encrypted_bundle text,
  p_encrypted_bundle text,
  p_key_version smallint
) returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
set lock_timeout = '2s'
as $$
declare v_updated boolean := false;
begin
  perform set_config('hivra.encryption_key_rewrap', 'on', true);
  update public.infrastructure_connection_secrets
    set encrypted_bundle = p_encrypted_bundle
    where connection_id = p_connection_id
      and encrypted_bundle = p_expected_encrypted_bundle
      and key_version = p_key_version;
  v_updated := found;
  perform set_config('hivra.encryption_key_rewrap', '', true);
  return v_updated;
exception when others then
  perform set_config('hivra.encryption_key_rewrap', '', true);
  raise;
end;
$$;

create or replace function public.rewrap_encryption_surface_v2(
  p_surface text,
  p_id uuid,
  p_expected jsonb,
  p_patch jsonb
) returns boolean
language plpgsql
security invoker
set search_path = pg_catalog, pg_temp
set lock_timeout = '2s'
as $$
declare v_updated boolean := false;
begin
  if p_id is null or jsonb_typeof(p_expected) is distinct from 'object'
    or jsonb_typeof(p_patch) is distinct from 'object' or p_patch = '{}'::jsonb
    or octet_length(p_expected::text) > 16777216 or octet_length(p_patch::text) > 16777216
  then return false; end if;

  if p_surface = 'infrastructure_capacity_orders_bootstrap' then
    if not (p_expected ?& array['encrypted_bootstrap_bundle'])
      or p_expected - array['encrypted_bootstrap_bundle'] <> '{}'::jsonb
      or not (p_patch ?& array['encrypted_bootstrap_bundle'])
      or p_patch - array['encrypted_bootstrap_bundle'] <> '{}'::jsonb
      or jsonb_typeof(p_patch->'encrypted_bootstrap_bundle') not in ('string','null')
    then return false; end if;
    perform set_config('hivra.encryption_key_rewrap', 'on', true);
    update public.infrastructure_capacity_orders o
      set encrypted_bootstrap_bundle=p_patch->>'encrypted_bootstrap_bundle'
      where o.id=p_id and jsonb_build_object(
        'encrypted_bootstrap_bundle',o.encrypted_bootstrap_bundle)=p_expected;
    v_updated := found;
    perform set_config('hivra.encryption_key_rewrap', '', true);
    return v_updated;

  elsif p_surface = 'bankr_deposit_wallet_credentials_key' then
    if not (p_expected ?& array['api_key_encrypted'])
      or p_expected - array['api_key_encrypted'] <> '{}'::jsonb
      or not (p_patch ?& array['api_key_encrypted'])
      or p_patch - array['api_key_encrypted'] <> '{}'::jsonb
      or jsonb_typeof(p_patch->'api_key_encrypted') not in ('string','null')
    then return false; end if;
    update public.bankr_deposit_wallet_credentials w
      set api_key_encrypted=p_patch->>'api_key_encrypted'
      where w.id=p_id and jsonb_build_object('api_key_encrypted',w.api_key_encrypted)=p_expected;

  elsif p_surface = 'instance_bankr_wallets_key' then
    if not (p_expected ?& array['api_key_encrypted'])
      or p_expected - array['api_key_encrypted'] <> '{}'::jsonb
      or not (p_patch ?& array['api_key_encrypted'])
      or p_patch - array['api_key_encrypted'] <> '{}'::jsonb
      or jsonb_typeof(p_patch->'api_key_encrypted') not in ('string','null')
    then return false; end if;
    update public.instance_bankr_wallets w
      set api_key_encrypted=p_patch->>'api_key_encrypted'
      where w.id=p_id and jsonb_build_object('api_key_encrypted',w.api_key_encrypted)=p_expected;

  elsif p_surface = 'hermes_chat_stream_jobs' then
    if not (p_expected ?& array['stream_request','fallback_request'])
      or p_expected - array['stream_request','fallback_request'] <> '{}'::jsonb
      or p_patch - array['stream_request','fallback_request'] <> '{}'::jsonb
      or exists(select 1 from jsonb_each(p_patch) e where jsonb_typeof(e.value)<>'object')
    then return false; end if;
    update public.hermes_chat_stream_jobs j set
      stream_request=case when p_patch?'stream_request' then p_patch->'stream_request' else j.stream_request end,
      fallback_request=case when p_patch?'fallback_request' then p_patch->'fallback_request' else j.fallback_request end
      where j.id=p_id and jsonb_build_object(
        'stream_request',j.stream_request,'fallback_request',j.fallback_request)=p_expected;
  else
    return false;
  end if;
  v_updated := found;
  return v_updated;
exception when others then
  perform set_config('hivra.encryption_key_rewrap', '', true);
  raise;
end;
$$;

create or replace function public.revoke_first_boot_on_secret_change()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  perform id from public.infrastructure_connections where id = old.connection_id for update;
  -- A ciphertext-only master-key rewrap or proven same-project token swap keeps
  -- the revision and every server identity, so original enrollments stay valid.
  if tg_op = 'UPDATE'
     and (
       coalesce(current_setting('hivra.same_project_token_replacement', true), '') = old.connection_id::text
       or (
         coalesce(current_setting('hivra.encryption_key_rewrap', true), '') = 'on'
         and new.key_version is not distinct from old.key_version
         and new.connection_id is not distinct from old.connection_id
       )
     ) then
    return new;
  end if;
  update public.infrastructure_first_boot_enrollments set phase = 'revoked',encrypted_token = null,
    updated_at = clock_timestamp() where connection_id = old.connection_id and phase not in ('revoked','failed');
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create or replace function public.guard_first_boot_operation_secret()
returns trigger language plpgsql set search_path=public,pg_temp as $$
begin
  perform id from public.infrastructure_connections where id=old.connection_id for update;
  if tg_op='UPDATE'
     and (
       coalesce(current_setting('hivra.same_project_token_replacement', true), '') = old.connection_id::text
       or (
         coalesce(current_setting('hivra.encryption_key_rewrap', true), '') = 'on'
         and new.key_version is not distinct from old.key_version
         and new.connection_id is not distinct from old.connection_id
       )
     ) then
    -- Same-project swap or ciphertext-only rewrap: refuse only while a setup step holds its lease.
    if exists (select 1 from public.infrastructure_first_boot_operations
      where connection_id=old.connection_id and abandoned_at is null
        and lease_expires_at>clock_timestamp()) then
      raise exception 'First-boot setup retains provider access' using errcode='55006';
    end if;
    return new;
  end if;
  if public.first_boot_retains_connection(old.connection_id) then
    raise exception 'First-boot setup retains provider access' using errcode='55006'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;

create or replace function public.guard_first_boot_operation_order()
returns trigger language plpgsql set search_path=public,pg_temp as $$
declare v_operation public.infrastructure_first_boot_operations%rowtype;
begin
  select * into v_operation from public.infrastructure_first_boot_operations where order_id=old.id;
  if not found then
    if tg_op='DELETE' then return old; end if;
    if new.cleanup_firewall_receipt is not null then
      raise exception 'No owned first-boot firewall' using errcode='55006'; end if;
    return new;
  end if;
  if tg_op='DELETE' then raise exception 'Retain first-boot resource evidence' using errcode='55006'; end if;
  if new.status in ('cleaning','deleted','cleanup_abandoned') then
    if v_operation.lease_expires_at>clock_timestamp() then
      raise exception 'First-boot setup is still leased' using errcode='55006'; end if;
    if v_operation.firewall_post_attempted_at is not null and (v_operation.firewall_receipt is null
      or new.cleanup_firewall_receipt is distinct from v_operation.firewall_receipt) then
      raise exception 'First-boot firewall requires complete resource cleanup' using errcode='55006'; end if;
    if v_operation.firewall_post_attempted_at is null and new.cleanup_firewall_receipt is not null then
      raise exception 'No owned first-boot firewall' using errcode='55006'; end if;
    if old.status='created_off' and (new.status<>'cleaning' or new.cleanup_lease_id is null
      or new.cleanup_lease_expires_at<=clock_timestamp()) then
      raise exception 'First-boot cleanup requires an owned lease' using errcode='55006'; end if;
    return new;
  end if;
  -- Ciphertext-only master-key rewrap of encrypted_bootstrap_bundle when no active setup lease is held.
  if coalesce(current_setting('hivra.encryption_key_rewrap', true), '') = 'on'
    and (v_operation.lease_expires_at is null or v_operation.lease_expires_at<=clock_timestamp())
    and (to_jsonb(old)-array['encrypted_bootstrap_bundle','updated_at'])
      is not distinct from (to_jsonb(new)-array['encrypted_bootstrap_bundle','updated_at'])
  then return new; end if;
  if (v_operation.lease_expires_at is null or v_operation.lease_expires_at<=clock_timestamp())
    and old.status='created_off' and new.status='created_off'
    and new.current_server_shape is not null
    and new.current_server_shape_fingerprint_sha256 is not null
    and row(old.current_server_shape,old.current_server_shape_fingerprint_sha256)
      is distinct from row(new.current_server_shape,new.current_server_shape_fingerprint_sha256)
    and (to_jsonb(old)-array['current_server_shape','current_server_shape_fingerprint_sha256','updated_at'])
      is not distinct from (to_jsonb(new)-array['current_server_shape','current_server_shape_fingerprint_sha256','updated_at'])
  then return new; end if;
  if v_operation.abandoned_at is null
    and (v_operation.lease_expires_at>clock_timestamp() or v_operation.firewall_post_attempted_at is not null)
    and (to_jsonb(old)-array['updated_at','provider_observed_at','observed_server_status','last_error_code'])
      is not distinct from (to_jsonb(new)-array['updated_at','provider_observed_at','observed_server_status','last_error_code']) then
    raise exception 'First-boot setup owns the capacity order' using errcode='55006'; end if;
  return new;
end;
$$;

-- Drop ON DELETE NO ACTION FKs on hivra_provider_resize_operations(connection_id,
-- deployment_target_id) so completed/terminal resize audit rows do not permanently
-- block Hetzner connection deletion; active resize operations are guarded below.
alter table public.hivra_provider_resize_operations
  drop constraint if exists hivra_provider_resize_operations_connection_id_fkey,
  drop constraint if exists hivra_provider_resize_operations_deployment_target_id_fkey;

create or replace function public.delete_infrastructure_connection(
  p_user_id text,
  p_connection_id uuid
)
returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_connection public.infrastructure_connections%rowtype;
begin
  select * into v_connection
  from public.infrastructure_connections
  where id = p_connection_id
    and user_id = p_user_id
  for update;

  if not found then return 'not_found'; end if;
  if v_connection.preflight_run_id is not null then return 'blocked'; end if;

  if exists (
    select 1
    from public.hivra_provider_resize_operations as resize_op
    where resize_op.user_id = p_user_id
      and resize_op.connection_id = p_connection_id
      and resize_op.status not in ('succeeded', 'failed', 'cancelled', 'removed')
  ) then
    return 'capacity_busy';
  end if;

  if v_connection.provider = 'hetzner-cloud' then
    perform capacity_order.id
    from public.infrastructure_capacity_orders as capacity_order
    where capacity_order.user_id = p_user_id
      and capacity_order.active_connection_id = p_connection_id
    order by capacity_order.id
    for update;

    if exists (
      select 1
      from public.infrastructure_capacity_orders as capacity_order
      where capacity_order.user_id = p_user_id
        and capacity_order.active_connection_id = p_connection_id
        and (
          capacity_order.status = 'creating'
          or capacity_order.provider_ssh_key_status = 'pending'
          or capacity_order.provider_server_status = 'pending'
          or (
            capacity_order.status = 'ambiguous'
            and (
              capacity_order.ssh_key_post_attempted_at
                >= now() - interval '60 seconds'
              or capacity_order.server_post_attempted_at
                >= now() - interval '60 seconds'
            )
          )
        )
    ) then
      return 'capacity_busy';
    end if;

    if exists (
      select 1
      from public.infrastructure_capacity_orders as capacity_order
      where capacity_order.user_id = p_user_id
        and capacity_order.active_connection_id = p_connection_id
        and capacity_order.external_cleanup_resolution_id is null
        and capacity_order.status = 'ambiguous'
        and (
          capacity_order.ssh_key_post_attempted_at is not null
          or capacity_order.server_post_attempted_at is not null
        )
    ) then
      return 'capacity_force_forget_required';
    end if;

    delete from public.infrastructure_capacity_orders
    where user_id = p_user_id
      and connection_id = p_connection_id
      and not exists (select 1 from public.infrastructure_first_boot_enrollments enrollment
        where enrollment.order_id = infrastructure_capacity_orders.id)
      and (
        status = 'quoted'
        or (
          status = 'provider_rejected'
          and provider_resource_id is null
          and provider_ssh_key_id is null
        )
      );

    update public.infrastructure_capacity_orders
    set active_connection_id = null,
        detached_at = now(),
        encrypted_bootstrap_bundle = null,
        bootstrap_key_version = null
    where user_id = p_user_id
      and connection_id = p_connection_id
      and active_connection_id = p_connection_id;
  end if;

  delete from public.infrastructure_connections
  where id = p_connection_id
    and user_id = p_user_id;
  return 'deleted';
end;
$$;

revoke all on function public.revoke_first_boot_on_secret_change(),
  public.guard_first_boot_operation_secret(),
  public.guard_first_boot_operation_order()
  from public, anon, authenticated;
revoke all on function public.rotate_infrastructure_connection_secret(uuid, text, text, smallint),
  public.rewrap_encryption_surface_v2(text, uuid, jsonb, jsonb),
  public.delete_infrastructure_connection(text, uuid)
  from public, anon, authenticated;
grant execute on function public.rotate_infrastructure_connection_secret(uuid, text, text, smallint),
  public.rewrap_encryption_surface_v2(text, uuid, jsonb, jsonb),
  public.delete_infrastructure_connection(text, uuid)
  to service_role;

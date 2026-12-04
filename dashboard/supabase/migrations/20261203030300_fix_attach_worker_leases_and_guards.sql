-- Batch 4 (P0-11, P1-11): Serialize attach worker queue claims with
-- worker_lease_until + FOR UPDATE SKIP LOCKED, permit desired_state='deleted'
-- even when interrupt_reason='computer_changed', expose operation dispatchedAt,
-- add live owner index, and re-pin attached-agent.py (d6ca93f05e00bd5e3f33fb32467871a191c3a947b8fa5bfb583b66ff56d80371).
-- Additive and idempotent.

alter table public.hivra_agent_attachments
  add column if not exists worker_lease_until timestamptz;
alter table public.hivra_agent_attachment_operations
  add column if not exists worker_lease_until timestamptz;

create index if not exists hivra_agent_attachments_owner_live_idx
  on public.hivra_agent_attachments(user_id)
  where phase in ('claimed','dispatched','attached');

-- Permit desired_state='deleted' transitions even when the computer's authority
-- changed while an interrupted step waited (interrupt_reason='computer_changed').
create or replace function public.guard_hivra_agent_attachment_lease()
returns trigger language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare p public.hivra_agent_attachments%rowtype;
begin
  select * into p from public.hivra_agent_attachments
    where source_id=old.id and phase in ('claimed','dispatched') and not lease_released;
  if not found then return new; end if;
  if old.desired_state is distinct from 'deleted'
    and new.desired_state='deleted'
    and new.operation_id is not distinct from old.operation_id
    and new.operation_kind is not distinct from old.operation_kind
    and new.operation_started_at is not distinct from old.operation_started_at
    and new.operation_payload is not distinct from old.operation_payload
    and new.status is not distinct from old.status
    and public.hivra_desktop_prepare_authority(new) is not distinct from public.hivra_desktop_prepare_authority(old)
  then return new; end if;
  if public.hivra_desktop_prepare_authority(new) is distinct from p.guest_authority
    or new.operation_id is distinct from p.id or new.operation_kind is distinct from 'agent_attach'
    or new.operation_started_at is distinct from old.operation_started_at
    or new.operation_payload is distinct from jsonb_build_object('attachmentId',p.id::text)
    or new.status is distinct from 'running' or new.desired_state is null or new.desired_state not in ('running','deleted')
    or (old.desired_state='deleted' and new.desired_state is distinct from 'deleted')
  then raise exception 'attachment requires its exact cancellation or terminal evidence before lease release' using errcode='55000'; end if;
  return new;
end;
$$;

create or replace function public.guard_hivra_agent_attachment_operation_lease()
returns trigger language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare o public.hivra_agent_attachment_operations%rowtype;
begin
  select * into o from public.hivra_agent_attachment_operations
    where source_id=old.id and phase in ('claimed','dispatched') and not lease_released;
  if not found then return new; end if;
  if old.desired_state is distinct from 'deleted'
    and new.desired_state='deleted'
    and new.operation_id is not distinct from old.operation_id
    and new.operation_kind is not distinct from old.operation_kind
    and new.operation_started_at is not distinct from old.operation_started_at
    and new.operation_payload is not distinct from old.operation_payload
    and new.status is not distinct from old.status
    and public.hivra_desktop_prepare_authority(new) is not distinct from public.hivra_desktop_prepare_authority(old)
  then return new; end if;
  if public.hivra_desktop_prepare_authority(new) is distinct from o.guest_authority
    or new.operation_id is distinct from o.id
    or new.operation_kind is distinct from (case o.kind when 'detach' then 'agent_detach' else 'agent_access_change' end)
    or new.operation_started_at is distinct from old.operation_started_at
    or new.operation_payload is distinct from jsonb_build_object('attachmentId',o.attachment_id::text,'operationId',o.id::text)
    or new.status is distinct from 'running' or new.desired_state is null or new.desired_state not in ('running','deleted')
    or (old.desired_state='deleted' and new.desired_state is distinct from 'deleted')
  then raise exception 'agent access or remove step requires its terminal evidence before lease release' using errcode='55000'; end if;
  return new;
end;
$$;

-- Atomically claim due work with FOR UPDATE SKIP LOCKED and a 12-minute worker lease.
create or replace function public.list_open_hivra_agent_attachment_work(p_limit integer)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog,pg_temp as $$
declare
  v_limit integer := greatest(1,least(coalesce(p_limit,20),100));
  v_now timestamptz := clock_timestamp();
  v_lease_until timestamptz := v_now + interval '12 minutes';
  v_items jsonb := '[]'::jsonb;
  v_rec record;
  v_taken integer := 0;
begin
  for v_rec in
    with open_steps as (
      select 'attach'::text as kind, p.id, p.user_id, null::uuid as attachment_id, p.last_attempt_at, p.created_at
        from public.hivra_agent_attachments p
        join public.hivra_agents a on a.id=p.source_id and a.user_id=p.user_id
        where p.phase in ('claimed','dispatched')
          and (p.worker_lease_until is null or p.worker_lease_until <= v_now)
          and (not p.lease_released or (a.status='running' and a.desired_state='running' and a.operation_id is null
            and coalesce(p.last_attempt_at,'-infinity'::timestamptz)<=v_now-interval '10 minutes'))
      union all
      select o.kind, o.id, o.user_id, o.attachment_id, o.last_attempt_at, o.created_at
        from public.hivra_agent_attachment_operations o
        join public.hivra_agents a on a.id=o.source_id and a.user_id=o.user_id
        where o.phase in ('claimed','dispatched')
          and (o.worker_lease_until is null or o.worker_lease_until <= v_now)
          and (not o.lease_released or (a.status='running' and a.desired_state='running' and a.operation_id is null
            and coalesce(o.last_attempt_at,'-infinity'::timestamptz)<=v_now-interval '10 minutes'))
    )
    select * from open_steps order by last_attempt_at asc nulls first, created_at, id limit v_limit * 2
  loop
    exit when v_taken >= v_limit;
    if v_rec.kind = 'attach' then
      perform 1 from public.hivra_agent_attachments t
        where t.id = v_rec.id
          and t.phase in ('claimed','dispatched')
          and (t.worker_lease_until is null or t.worker_lease_until <= v_now)
        for update skip locked;
      if found then
        update public.hivra_agent_attachments
          set last_attempt_at = v_now, worker_lease_until = v_lease_until
          where id = v_rec.id;
        v_items := v_items || jsonb_build_array(
          jsonb_build_object('kind','attach','ownerId',v_rec.user_id,'id',v_rec.id)
        );
        v_taken := v_taken + 1;
      end if;
    else
      perform 1 from public.hivra_agent_attachment_operations t
        where t.id = v_rec.id
          and t.phase in ('claimed','dispatched')
          and (t.worker_lease_until is null or t.worker_lease_until <= v_now)
        for update skip locked;
      if found then
        update public.hivra_agent_attachment_operations
          set last_attempt_at = v_now, worker_lease_until = v_lease_until
          where id = v_rec.id;
        v_items := v_items || jsonb_build_array(
          jsonb_build_object('kind',v_rec.kind,'ownerId',v_rec.user_id,'id',v_rec.id,'attachmentId',v_rec.attachment_id)
        );
        v_taken := v_taken + 1;
      end if;
    end if;
  end loop;
  return v_items;
end;
$$;

create or replace function public.release_hivra_agent_attachment_work_lease(p_kind text, p_id uuid)
returns boolean language plpgsql volatile security definer set search_path=pg_catalog,pg_temp as $$
begin
  if p_id is null or p_kind is null or p_kind not in ('attach','access_change','detach') then
    return false;
  end if;
  if p_kind = 'attach' then
    update public.hivra_agent_attachments set worker_lease_until = null where id = p_id;
  else
    update public.hivra_agent_attachment_operations set worker_lease_until = null where id = p_id;
  end if;
  return found;
end;
$$;

create or replace function public.read_hivra_agent_attachment_operation(p_owner text,p_operation_id uuid)
returns jsonb language sql stable security definer set search_path=pg_catalog,pg_temp as $$
  select jsonb_build_object('version',1,'operationId',o.id,'attachmentId',o.attachment_id,'ownerId',o.user_id,
    'kind',o.kind,'phase',o.phase,'grants',o.grants,'previousGrants',p.grants,'guestAuthority',o.guest_authority,
    'reviewSha256',o.review_sha256,'installationId',r.installation_id,'agentName',p.intent->>'agentName',
    'desiredState',a.desired_state,'computerStatus',a.status,'computerOperationId',a.operation_id,'createdAt',o.created_at,
    'dispatchedAt',o.dispatched_at,'leaseReleased',o.lease_released,'interruptReason',o.interrupt_reason)
  from public.hivra_agent_attachment_operations o
  join public.hivra_agent_attachments p on p.id=o.attachment_id and p.user_id=o.user_id
  join public.hivra_agent_attachment_installations r on r.operation_id=p.id
  join public.hivra_agents a on a.id=o.source_id and a.user_id=o.user_id
  where o.id=p_operation_id and o.user_id=p_owner;
$$;

create or replace function public.dispatch_hivra_attachment_activation_v2(
  p_owner text,p_operation_id uuid,p_activation_id uuid,p_expected_generation bigint,
  p_expected_authority jsonb,p_observed_boot_id uuid,p_expected_staged jsonb,
  p_service_policy_sha256 text,p_program_sha256 text,p_service_definition_sha256 text,p_instance_token text
) returns boolean language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  p public.hivra_agent_attachments%rowtype;
  a public.hivra_agents%rowtype;
  m public.hivra_canonical_source_mappings%rowtype;
  r public.hivra_agent_attachment_installations%rowtype;
  o public.hivra_agent_attachment_guest_observations%rowtype;
  s jsonb; request jsonb; saved text;
begin
  if p_owner is null or p_operation_id is null or p_activation_id is null
    or p_expected_generation is null or p_expected_authority is null or p_observed_boot_id is null
    or jsonb_typeof(p_expected_staged) is distinct from 'object' or octet_length(p_expected_staged::text)>16384
    or p_service_policy_sha256 is distinct from '12b0537d0db3de953d07ddd3d050508c47af0d6c9ff1238abdaee7fae4f4917d'
    or p_program_sha256 is distinct from 'd6ca93f05e00bd5e3f33fb32467871a191c3a947b8fa5bfb583b66ff56d80371'
    or p_service_definition_sha256 is null or p_service_definition_sha256 !~ '^[0-9a-f]{64}$'
    or p_instance_token is null or p_instance_token !~ '^[0-9a-f]{64}$'
  then return false; end if;
  select * into p from public.hivra_agent_attachments where id=p_operation_id and user_id=p_owner;
  if not found or p.phase is distinct from 'dispatched' or p.grants is null
    or p.authority_generation is distinct from p_expected_generation
    or p.guest_authority is distinct from p_expected_authority then return false; end if;
  select * into a from public.hivra_agents where id=p.source_id and user_id=p_owner for update;
  if not found or a.operation_id is distinct from p.id or a.operation_kind is distinct from 'agent_attach'
    or a.operation_payload is distinct from jsonb_build_object('attachmentId',p.id::text)
    or a.status is distinct from 'running' or a.desired_state is distinct from 'running'
    or public.hivra_desktop_prepare_authority(a) is distinct from p_expected_authority
    or not public.hivra_desktop_prepare_binding_ready(a) then return false; end if;
  select * into m from public.hivra_canonical_source_mappings
    where computer_id=p.computer_id and user_id=p_owner and source_kind='hivra' and source_id=a.id for update;
  if not found then return false; end if;
  perform 1 from public.hivra_canonical_relationship_authority where computer_id=p.computer_id and user_id=p_owner
    and write_authority='canonical' and generation=p_expected_generation and command_id=p.authority_command_id for update;
  if not found then return false; end if;
  select * into p from public.hivra_agent_attachments where id=p_operation_id and user_id=p_owner for update;
  if p.phase is distinct from 'dispatched'
    or exists(select 1 from public.hivra_agent_attachment_activation_dispatches where operation_id=p.id)
  then return false; end if;
  select * into r from public.hivra_agent_attachment_installations where operation_id=p.id;
  if not found then return false; end if;
  select * into o from public.hivra_agent_attachment_guest_observations where operation_id=p.id;
  if not found or o.boot_id is distinct from p_observed_boot_id then return false; end if;
  select result into s from public.hivra_agent_attachment_staging_results where operation_id=p.id;
  if not found or s is distinct from p_expected_staged or s->>'bootId' is distinct from o.boot_id::text
    or s->'identity' is distinct from jsonb_build_object('operationId',p.id::text,'dispatchId',p.dispatch_id::text,
      'installationId',r.installation_id::text,'bindingId',r.binding_id::text,
      'computerId',p.computer_id::text,'sourceId',p.source_id::text,'architecture',r.architecture)
  then return false; end if;
  if exists(select 1 from public.hivra_canonical_agent_identities where id=p.agent_identity_id)
    or exists(select 1 from public.hivra_canonical_primary_bindings where computer_id=p.computer_id and status='active')
    or exists(select 1 from public.hivra_canonical_runtime_installations where computer_id=p.computer_id and status<>'removed')
  then return false; end if;
  select instance_token into saved from public.hivra_agent_attachment_secrets where operation_id=p.id;
  if found and saved is distinct from p_instance_token then return false; end if;
  if not found then
    insert into public.hivra_agent_attachment_secrets(operation_id,instance_token) values(p.id,p_instance_token);
  end if;
  request:=jsonb_build_object('version',2,'operationId',p.id::text,'activationId',p_activation_id::text,
    'generation',p_expected_generation::text,'servicePolicySha256',p_service_policy_sha256,
    'programSha256',p_program_sha256,'serviceDefinitionSha256',p_service_definition_sha256,'grants',p.grants,
    'agentName',p.intent->>'agentName','staged',s);
  insert into public.hivra_agent_attachment_activation_dispatches(operation_id,activation_id,request)
    values(p.id,p_activation_id,request);
  insert into public.hivra_agent_attachment_activation_outbox(operation_id,activation_id,event_kind,payload)
    values(p.id,p_activation_id,'service_activation_dispatched',request);
  return true;
end;
$$;

revoke all on function public.guard_hivra_agent_attachment_lease(),
  public.guard_hivra_agent_attachment_operation_lease()
  from public,anon,authenticated,service_role;
revoke all on function public.list_open_hivra_agent_attachment_work(integer),
  public.release_hivra_agent_attachment_work_lease(text,uuid),
  public.read_hivra_agent_attachment_operation(text,uuid),
  public.dispatch_hivra_attachment_activation_v2(text,uuid,uuid,bigint,jsonb,uuid,jsonb,text,text,text,text)
  from public,anon,authenticated;
grant execute on function public.list_open_hivra_agent_attachment_work(integer),
  public.release_hivra_agent_attachment_work_lease(text,uuid),
  public.read_hivra_agent_attachment_operation(text,uuid),
  public.dispatch_hivra_attachment_activation_v2(text,uuid,uuid,bigint,jsonb,uuid,jsonb,text,text,text,text)
  to service_role;

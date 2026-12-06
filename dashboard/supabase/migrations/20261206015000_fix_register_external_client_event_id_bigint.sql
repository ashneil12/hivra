-- Fix hivra_brain_register_external_client v_event_id regression from 20261204190000:
-- public.hivra_canonical_source_events.event_id and
-- public.hivra_canonical_agent_identities.source_event_id are BIGINT, not UUID.
-- Preserves the expanded client_kind allowlist added in 20261204190000.

create or replace function public.hivra_brain_register_external_client(
  p_org_id uuid,
  p_owner_user_id text,
  p_label text,
  p_client_kind text
)
returns table (
  client_id uuid,
  principal_id uuid,
  nonce text,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_label text := btrim(coalesce(p_label, ''));
  v_identity_id uuid := gen_random_uuid();
  v_event_id bigint;
  v_has_source_event_col boolean;
  v_principal_id uuid;
  v_client_id uuid;
  v_nonce text;
  v_expires_at timestamptz;
begin
  if char_length(v_label) < 1 or char_length(v_label) > 120 then
    raise exception 'hivra_brain: client label must be between 1 and 120 characters' using errcode = 'HN422';
  end if;
  if p_client_kind is null or p_client_kind not in (
    'claude_desktop', 'claude_code', 'codex', 'cursor', 'windsurf',
    'gemini_cli', 'opencode', 'antigravity', 't3_code', 'local_cli', 'custom_app'
  ) then
    raise exception 'hivra_brain: invalid client_kind' using errcode = 'HN422';
  end if;
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;
  if not exists (
    select 1
      from public.hivra_org_members
     where org_id = p_org_id
       and user_id = p_owner_user_id
       and removed_at is null
  ) then
    raise exception 'hivra_net: not a member of this organization' using errcode = 'HN403';
  end if;

  select exists (
    select 1
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'hivra_canonical_agent_identities'
       and column_name = 'source_event_id'
  ) into v_has_source_event_col;

  if v_has_source_event_col then
    execute 'insert into public.hivra_canonical_source_events(source_kind, source_id, source_operation, payload, processed_at) values ($1, $2, $3, $4, clock_timestamp()) returning event_id'
      into v_event_id
      using 'hivra', v_identity_id, 'insert', jsonb_build_object('external_client', p_client_kind, 'label', v_label);
    execute 'insert into public.hivra_canonical_agent_identities(id, user_id, name, status, source_event_id) values ($1, $2, $3, $4, $5)'
      using v_identity_id, p_owner_user_id, v_label, 'active', v_event_id;
  else
    execute 'insert into public.hivra_canonical_agent_identities(id, user_id) values ($1, $2)'
      using v_identity_id, p_owner_user_id;
  end if;

  v_principal_id := public.hivra_net_begin_join(p_org_id, v_identity_id, p_owner_user_id, p_owner_user_id);

  insert into public.hivra_brain_external_clients (org_id, principal_id, user_id, label, client_kind)
  values (p_org_id, v_principal_id, p_owner_user_id, v_label, p_client_kind)
  returning id into v_client_id;

  select n.nonce, n.expires_at into v_nonce, v_expires_at
    from public.hivra_brain_issue_nonce(p_org_id, v_principal_id, 'join', 900) n;

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.external_client.register',
    p_owner_user_id,
    null,
    v_principal_id,
    left('external_client:' || p_client_kind, 256),
    'allow',
    'brain:external_client_register',
    null,
    null,
    null,
    null,
    jsonb_build_object('clientId', v_client_id, 'clientKind', p_client_kind)
  );

  return query select v_client_id, v_principal_id, v_nonce, v_expires_at;
end;
$$;

revoke all on function
  public.hivra_brain_register_external_client(uuid, text, text, text)
  from public, anon, authenticated;

grant execute on function
  public.hivra_brain_register_external_client(uuid, text, text, text)
  to service_role;

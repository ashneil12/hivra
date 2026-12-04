-- Local <-> Cloud Agent Sync, Zero-MCP Shared Memory Auto-Enroll, Unified Agent Mesh,
-- and Ephemeral Session Moves.
--
-- Design: docs/superpowers/specs/2026-12-04-local-cloud-agent-sync-and-mesh.md
-- Builds on Package B1 (20261008100000_agent_network_identity_policy.sql),
-- Tier A Shared Memory (20261201100000_shared_memory_tier_a.sql), and
-- Workflows & External Clients (20261201110000_shared_memory_workflows_and_apps.sql).
--
-- Access: service role only. Row level security is enabled with no policy,
-- every API role is revoked, and service_role may SELECT the tables but write
-- them only through SECURITY DEFINER functions.
--
-- Class: additive, idempotent on re-run.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Expand hivra_brain_external_clients.client_kind for all local coding agents
-- ---------------------------------------------------------------------------

do $$
declare
  v_conname text;
begin
  for v_conname in
    select conname
      from pg_constraint
     where conrelid = 'public.hivra_brain_external_clients'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%client_kind%'
  loop
    execute format('alter table public.hivra_brain_external_clients drop constraint %I', v_conname);
  end loop;
end
$$;

alter table public.hivra_brain_external_clients
  add constraint hivra_brain_external_clients_client_kind_check
  check (
    client_kind in (
      'claude_desktop',
      'claude_code',
      'codex',
      'cursor',
      'windsurf',
      'gemini_cli',
      'opencode',
      'antigravity',
      't3_code',
      'local_cli',
      'custom_app'
    )
  );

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
  v_event_id uuid;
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

-- ---------------------------------------------------------------------------
-- 2. Unified Agent Mesh: Live Presence (hivra_mesh_presence)
-- ---------------------------------------------------------------------------

create table if not exists public.hivra_mesh_presence (
  org_id uuid not null,
  principal_id uuid not null,
  peer_id text not null check (char_length(btrim(peer_id)) between 1 and 160),
  runtime text not null check (char_length(btrim(runtime)) between 1 and 64),
  location text not null check (location in ('local', 'cloud')),
  host_label text not null check (char_length(btrim(host_label)) between 1 and 120),
  computer_id text,
  repo_label text,
  git_branch text,
  state text not null check (state in ('working', 'idle', 'blocked', 'done', 'offline')),
  summary text not null default '' check (char_length(summary) <= 240),
  capabilities text[] not null default '{}',
  updated_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  primary key (org_id, principal_id, peer_id),
  foreign key (org_id, principal_id)
    references public.hivra_principals (org_id, id) on delete cascade
);

create index if not exists hivra_mesh_presence_org_expires_idx
  on public.hivra_mesh_presence (org_id, expires_at desc);

alter table public.hivra_mesh_presence enable row level security;
revoke all on table public.hivra_mesh_presence from public, anon, authenticated;
grant select on table public.hivra_mesh_presence to service_role;

create or replace function public.hivra_mesh_upsert_presence(
  p_org_id uuid,
  p_principal_id uuid,
  p_peer_id text,
  p_runtime text,
  p_location text,
  p_host_label text,
  p_computer_id text default null,
  p_repo_label text default null,
  p_git_branch text default null,
  p_state text default 'idle',
  p_summary text default '',
  p_capabilities text[] default '{}',
  p_ttl_seconds integer default 90
)
returns public.hivra_mesh_presence
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_peer_id text := btrim(coalesce(p_peer_id, ''));
  v_runtime text := lower(btrim(coalesce(p_runtime, 'custom')));
  v_host_label text := btrim(coalesce(p_host_label, 'unknown'));
  v_summary text := left(coalesce(p_summary, ''), 240);
  v_ttl integer := greatest(15, least(coalesce(p_ttl_seconds, 90), 300));
  v_now timestamptz := clock_timestamp();
  v_row public.hivra_mesh_presence;
begin
  if char_length(v_peer_id) < 1 or char_length(v_peer_id) > 160 then
    raise exception 'hivra_mesh: peer_id must be 1..160 chars' using errcode = 'HN422';
  end if;
  if p_location is null or p_location not in ('local', 'cloud') then
    raise exception 'hivra_mesh: location must be local or cloud' using errcode = 'HN422';
  end if;
  if p_state is null or p_state not in ('working', 'idle', 'blocked', 'done', 'offline') then
    raise exception 'hivra_mesh: invalid state' using errcode = 'HN422';
  end if;

  insert into public.hivra_mesh_presence (
    org_id, principal_id, peer_id, runtime, location, host_label,
    computer_id, repo_label, git_branch, state, summary, capabilities,
    updated_at, expires_at
  ) values (
    p_org_id, p_principal_id, v_peer_id, v_runtime, p_location, left(v_host_label, 120),
    nullif(btrim(coalesce(p_computer_id, '')), ''),
    nullif(left(btrim(coalesce(p_repo_label, '')), 160), ''),
    nullif(left(btrim(coalesce(p_git_branch, '')), 120), ''),
    p_state, v_summary, coalesce(p_capabilities, '{}'),
    v_now, v_now + make_interval(secs => v_ttl)
  )
  on conflict (org_id, principal_id, peer_id) do update
     set runtime = excluded.runtime,
         location = excluded.location,
         host_label = excluded.host_label,
         computer_id = excluded.computer_id,
         repo_label = excluded.repo_label,
         git_branch = excluded.git_branch,
         state = excluded.state,
         summary = excluded.summary,
         capabilities = excluded.capabilities,
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.hivra_mesh_list_presence(
  p_org_id uuid
)
returns setof public.hivra_mesh_presence
language sql
security definer
set search_path = pg_catalog, public
as $$
  select *
    from public.hivra_mesh_presence
   where org_id = p_org_id
     and expires_at > clock_timestamp()
   order by updated_at desc
   limit 100;
$$;

-- ---------------------------------------------------------------------------
-- 3. Unified Agent Mesh: Peer Messages (hivra_mesh_messages)
-- ---------------------------------------------------------------------------

create table if not exists public.hivra_mesh_messages (
  org_id uuid not null,
  message_id uuid not null,
  thread_id text not null check (char_length(btrim(thread_id)) between 1 and 120),
  from_principal_id uuid not null,
  to_principal_id uuid not null,
  from_peer_id text not null check (char_length(btrim(from_peer_id)) between 1 and 160),
  to_peer_id text not null check (char_length(btrim(to_peer_id)) between 1 and 160),
  kind text not null check (kind in ('note', 'question', 'answer', 'handoff', 'status_ping')),
  delivery_mode text not null check (delivery_mode in ('inbox', 'wake_sync', 'wake_async')),
  hop_depth integer not null default 0 check (hop_depth between 0 and 3),
  trace_id text not null check (char_length(btrim(trace_id)) between 1 and 120),
  body_md text not null check (char_length(body_md) between 1 and 8192),
  artifacts jsonb not null default '[]'::jsonb,
  status text not null default 'queued' check (status in ('queued', 'delivered', 'answered', 'expired', 'rejected')),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  acked_at timestamptz,
  primary key (org_id, message_id),
  foreign key (org_id, from_principal_id)
    references public.hivra_principals (org_id, id) on delete cascade,
  foreign key (org_id, to_principal_id)
    references public.hivra_principals (org_id, id) on delete cascade
);

create index if not exists hivra_mesh_messages_inbox_idx
  on public.hivra_mesh_messages (org_id, to_principal_id, status, created_at desc);

create index if not exists hivra_mesh_messages_edge_rate_idx
  on public.hivra_mesh_messages (org_id, from_principal_id, to_principal_id, created_at desc);

alter table public.hivra_mesh_messages enable row level security;
revoke all on table public.hivra_mesh_messages from public, anon, authenticated;
grant select on table public.hivra_mesh_messages to service_role;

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
set search_path = pg_catalog, public
as $$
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

  select * into v_existing
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and message_id = p_message_id;

  if found then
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
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.hivra_mesh_list_inbox(
  p_org_id uuid,
  p_to_principal_id uuid,
  p_to_peer_id text default null,
  p_include_delivered boolean default false,
  p_limit integer default 50
)
returns setof public.hivra_mesh_messages
language sql
security definer
set search_path = pg_catalog, public
as $$
  select *
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and to_principal_id = p_to_principal_id
     and (p_to_peer_id is null or to_peer_id = p_to_peer_id)
     and expires_at > clock_timestamp()
     and (
       status = 'queued'
       or (coalesce(p_include_delivered, false) and status in ('delivered', 'answered'))
     )
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 50), 100));
$$;

create or replace function public.hivra_mesh_ack_message(
  p_org_id uuid,
  p_message_id uuid,
  p_to_principal_id uuid,
  p_status text default 'delivered'
)
returns public.hivra_mesh_messages
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.hivra_mesh_messages;
begin
  if p_status is null or p_status not in ('delivered', 'answered', 'rejected') then
    raise exception 'hivra_mesh: invalid ack status' using errcode = 'HN422';
  end if;

  update public.hivra_mesh_messages
     set status = p_status,
         acked_at = clock_timestamp()
   where org_id = p_org_id
     and message_id = p_message_id
     and to_principal_id = p_to_principal_id
  returning * into v_row;

  if not found then
    raise exception 'hivra_mesh: message not found' using errcode = 'HN404';
  end if;

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Ephemeral Local <-> Cloud Session Moves (hivra_session_moves)
-- ---------------------------------------------------------------------------

create table if not exists public.hivra_session_moves (
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  move_id uuid not null,
  user_id text not null,
  initiated_by_principal_id uuid,
  direction text not null check (direction in ('local_to_cloud', 'cloud_to_local')),
  mode text not null check (mode in ('transfer', 'delegate')),
  runtime text not null check (char_length(btrim(runtime)) between 1 and 64),
  target_computer_id text not null check (char_length(btrim(target_computer_id)) between 1 and 160),
  workspace_strategy text not null check (workspace_strategy in ('git_patch_bundle', 'mutagen_sync')),
  session_strategy text not null check (session_strategy in ('native_resume', 'shared_memory_handoff')),
  manifest jsonb not null default '{}'::jsonb,
  state text not null check (
    state in ('preparing', 'syncing_workspace', 'transferring_session', 'resuming', 'active', 'failed', 'rolled_back')
  ),
  encrypted_bundle text,
  bundle_sha256 text,
  bundle_expires_at timestamptz,
  bundle_purged_at timestamptz,
  resume_command text,
  error_message text,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (org_id, move_id)
);

create index if not exists hivra_session_moves_org_created_idx
  on public.hivra_session_moves (org_id, created_at desc);

alter table public.hivra_session_moves enable row level security;
revoke all on table public.hivra_session_moves from public, anon, authenticated;
grant select on table public.hivra_session_moves to service_role;

create or replace function public.hivra_moves_create(
  p_org_id uuid,
  p_move_id uuid,
  p_user_id text,
  p_initiated_by_principal_id uuid,
  p_direction text,
  p_mode text,
  p_runtime text,
  p_target_computer_id text,
  p_workspace_strategy text,
  p_session_strategy text,
  p_manifest jsonb,
  p_encrypted_bundle text default null,
  p_bundle_sha256 text default null,
  p_bundle_ttl_seconds integer default 900
)
returns public.hivra_session_moves
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_ttl integer := greatest(60, least(coalesce(p_bundle_ttl_seconds, 900), 900));
  v_row public.hivra_session_moves;
begin
  insert into public.hivra_session_moves (
    org_id, move_id, user_id, initiated_by_principal_id,
    direction, mode, runtime, target_computer_id,
    workspace_strategy, session_strategy, manifest, state,
    encrypted_bundle, bundle_sha256, bundle_expires_at,
    created_at, updated_at
  ) values (
    p_org_id, p_move_id, p_user_id, p_initiated_by_principal_id,
    p_direction, p_mode, lower(btrim(p_runtime)), btrim(p_target_computer_id),
    p_workspace_strategy, p_session_strategy, coalesce(p_manifest, '{}'::jsonb), 'preparing',
    p_encrypted_bundle, p_bundle_sha256,
    case when p_encrypted_bundle is not null then v_now + make_interval(secs => v_ttl) else null end,
    v_now, v_now
  )
  returning * into v_row;

  return v_row;
end;
$$;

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
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_should_purge boolean := coalesce(p_purge_bundle, false) or p_state in ('active', 'failed', 'rolled_back');
  v_row public.hivra_session_moves;
begin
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

  if not found then
    raise exception 'hivra_moves: move not found' using errcode = 'HN404';
  end if;

  return v_row;
end;
$$;

create or replace function public.hivra_moves_purge_expired()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count integer;
begin
  update public.hivra_session_moves
     set encrypted_bundle = null,
         bundle_purged_at = clock_timestamp(),
         updated_at = clock_timestamp()
   where encrypted_bundle is not null
     and bundle_expires_at is not null
     and bundle_expires_at <= clock_timestamp();

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function public.hivra_moves_list(
  p_org_id uuid,
  p_limit integer default 25
)
returns setof public.hivra_session_moves
language sql
security definer
set search_path = pg_catalog, public
as $$
  select *
    from public.hivra_session_moves
   where org_id = p_org_id
   order by created_at desc
   limit greatest(1, least(coalesce(p_limit, 25), 100));
$$;

-- ---------------------------------------------------------------------------
-- 5. Function permissions: service_role only
-- ---------------------------------------------------------------------------

revoke all on function
  public.hivra_brain_register_external_client(uuid, text, text, text),
  public.hivra_mesh_upsert_presence(uuid, uuid, text, text, text, text, text, text, text, text, text, text[], integer),
  public.hivra_mesh_list_presence(uuid),
  public.hivra_mesh_enqueue_message(uuid, uuid, text, uuid, uuid, text, text, text, text, integer, text, text, jsonb, integer, integer),
  public.hivra_mesh_list_inbox(uuid, uuid, text, boolean, integer),
  public.hivra_mesh_ack_message(uuid, uuid, uuid, text),
  public.hivra_moves_create(uuid, uuid, text, uuid, text, text, text, text, text, text, jsonb, text, text, integer),
  public.hivra_moves_update_state(uuid, uuid, text, text, text, boolean),
  public.hivra_moves_purge_expired(),
  public.hivra_moves_list(uuid, integer)
  from public, anon, authenticated;

grant execute on function
  public.hivra_brain_register_external_client(uuid, text, text, text),
  public.hivra_mesh_upsert_presence(uuid, uuid, text, text, text, text, text, text, text, text, text, text[], integer),
  public.hivra_mesh_list_presence(uuid),
  public.hivra_mesh_enqueue_message(uuid, uuid, text, uuid, uuid, text, text, text, text, integer, text, text, jsonb, integer, integer),
  public.hivra_mesh_list_inbox(uuid, uuid, text, boolean, integer),
  public.hivra_mesh_ack_message(uuid, uuid, uuid, text),
  public.hivra_moves_create(uuid, uuid, text, uuid, text, text, text, text, text, text, jsonb, text, text, integer),
  public.hivra_moves_update_state(uuid, uuid, text, text, text, boolean),
  public.hivra_moves_purge_expired(),
  public.hivra_moves_list(uuid, integer)
  to service_role;

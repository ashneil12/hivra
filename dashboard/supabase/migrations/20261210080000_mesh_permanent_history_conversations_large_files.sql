-- Permanent Agent Mesh History, 50 GB Large File Sharing, and Full Cross-Agent Conversation History
--
-- 1. Removes the 30-day expiry default on hivra_mesh_messages and hivra_mesh_artifacts (expires_at is nullable
--    and defaults to NULL = permanent; optional positive p_ttl_seconds still supported up to 10 years).
-- 2. Raises hivra_mesh_artifacts and mesh-artifacts storage bucket limit from 500 MB to 50 GB (53,687,091,200 bytes).
-- 3. Adds hivra_mesh_conversations and hivra_mesh_conversation_turns tables + RPCs with org/principal isolation,
--    FTS + substring search, and atomic stale-turn cleanup.

-- ---------------------------------------------------------------------------
-- 1. Permanent mesh messages & 50 GB permanent artifacts
-- ---------------------------------------------------------------------------

alter table public.hivra_mesh_messages
  alter column expires_at drop not null;

alter table public.hivra_mesh_artifacts
  alter column expires_at drop not null;

update public.hivra_mesh_messages
   set expires_at = null
 where expires_at is not null
   and expires_at > clock_timestamp();

update public.hivra_mesh_artifacts
   set expires_at = null
 where expires_at is not null
   and expires_at > clock_timestamp();

do $$
declare
  v_con record;
begin
  for v_con in
    select conname
      from pg_constraint
     where conrelid = 'public.hivra_mesh_artifacts'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%size_bytes%'
  loop
    execute format('alter table public.hivra_mesh_artifacts drop constraint %I', v_con.conname);
  end loop;
  alter table public.hivra_mesh_artifacts
    add constraint hivra_mesh_artifacts_size_bytes_check
    check (size_bytes between 1 and 53687091200);
end $$;

do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit)
    values ('mesh-artifacts', 'mesh-artifacts', false, 53687091200)
    on conflict (id) do update
      set public = false,
          file_size_limit = 53687091200;
  end if;
end $$;

-- Update hivra_mesh_enqueue_message preserving advisory lock, idempotency HN409, and column bounds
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
  p_ttl_seconds integer default null,
  p_max_per_hour integer default 60
)
returns public.hivra_mesh_messages
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_row public.hivra_mesh_messages;
  v_existing public.hivra_mesh_messages;
  v_recent_count integer;
  v_expires_at timestamptz := null;
  v_max integer := greatest(1, least(coalesce(p_max_per_hour, 60), 600));
begin
  if p_ttl_seconds is not null and p_ttl_seconds > 0 then
    v_expires_at := clock_timestamp() + make_interval(secs => greatest(60, least(p_ttl_seconds, 315360000)));
  end if;

  if p_hop_depth is null or p_hop_depth < 0 or p_hop_depth > 3 then
    raise exception 'hivra_mesh: hop_depth must be between 0 and 3' using errcode = 'HN422';
  end if;
  if p_body_md is null or char_length(p_body_md) = 0 or char_length(p_body_md) > 8192 then
    raise exception 'hivra_mesh: body_md must be 1..8192 chars' using errcode = 'HN422';
  end if;

  perform pg_advisory_xact_lock(hashtext('hivra_mesh_send:' || p_org_id::text || ':' || p_from_principal_id::text));

  select * into v_existing
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and message_id = p_message_id;

  if found then
    if v_existing.from_principal_id <> p_from_principal_id
       or v_existing.to_principal_id is distinct from p_to_principal_id then
      raise exception 'hivra_mesh: message_id already exists for another principal or recipient' using errcode = 'HN409';
    end if;
    return v_existing;
  end if;

  select count(*)::integer into v_recent_count
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and from_principal_id = p_from_principal_id
     and created_at >= clock_timestamp() - interval '1 hour';

  if v_recent_count >= v_max then
    raise exception 'hivra_mesh: hourly mesh message rate limit exceeded (% / hour)', v_max using errcode = 'HN429';
  end if;

  insert into public.hivra_mesh_messages (
    org_id, message_id, thread_id, from_principal_id, to_principal_id,
    from_peer_id, to_peer_id, kind, delivery_mode, hop_depth, trace_id,
    body_md, artifacts, created_at, expires_at
  )
  values (
    p_org_id,
    p_message_id,
    left(btrim(coalesce(nullif(p_thread_id, ''), p_message_id::text)), 120),
    p_from_principal_id,
    p_to_principal_id,
    left(btrim(p_from_peer_id), 160),
    left(btrim(p_to_peer_id), 160),
    p_kind,
    p_delivery_mode,
    p_hop_depth,
    left(btrim(coalesce(nullif(p_trace_id, ''), p_message_id::text)), 120),
    p_body_md,
    coalesce(p_artifacts, '[]'::jsonb),
    clock_timestamp(),
    v_expires_at
  )
  on conflict (org_id, message_id) do nothing
  returning * into v_row;

  if v_row.message_id is null then
    select * into v_row
      from public.hivra_mesh_messages
     where org_id = p_org_id and message_id = p_message_id;
    if v_row.from_principal_id <> p_from_principal_id
       or v_row.to_principal_id is distinct from p_to_principal_id then
      raise exception 'hivra_mesh: message_id already exists for another principal or recipient' using errcode = 'HN409';
    end if;
  end if;

  return v_row;
end;
$$;

-- Update hivra_mesh_enqueue_message_v2 preserving advisory lock, idempotency HN409, and column bounds
create or replace function public.hivra_mesh_enqueue_message_v2(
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
  p_ttl_seconds integer default null,
  p_max_per_hour integer default 60,
  p_in_reply_to uuid default null
)
returns public.hivra_mesh_messages
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_row public.hivra_mesh_messages;
  v_existing public.hivra_mesh_messages;
  v_recent_count integer;
  v_expires_at timestamptz := null;
  v_max integer := greatest(1, least(coalesce(p_max_per_hour, 60), 600));
begin
  if p_ttl_seconds is not null and p_ttl_seconds > 0 then
    v_expires_at := clock_timestamp() + make_interval(secs => greatest(60, least(p_ttl_seconds, 315360000)));
  end if;

  if p_hop_depth is null or p_hop_depth < 0 or p_hop_depth > 3 then
    raise exception 'hivra_mesh: hop_depth must be between 0 and 3' using errcode = 'HN422';
  end if;
  if p_body_md is null or char_length(p_body_md) = 0 or char_length(p_body_md) > 8192 then
    raise exception 'hivra_mesh: body_md must be 1..8192 chars' using errcode = 'HN422';
  end if;

  perform pg_advisory_xact_lock(hashtext('hivra_mesh_send:' || p_org_id::text || ':' || p_from_principal_id::text));

  select * into v_existing
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and message_id = p_message_id;

  if found then
    if v_existing.from_principal_id <> p_from_principal_id
       or v_existing.to_principal_id is distinct from p_to_principal_id then
      raise exception 'hivra_mesh: message_id already exists for another principal or recipient' using errcode = 'HN409';
    end if;
    return v_existing;
  end if;

  select count(*)::integer into v_recent_count
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and from_principal_id = p_from_principal_id
     and created_at >= clock_timestamp() - interval '1 hour';

  if v_recent_count >= v_max then
    raise exception 'hivra_mesh: hourly mesh message rate limit exceeded (% / hour)', v_max using errcode = 'HN429';
  end if;

  insert into public.hivra_mesh_messages (
    org_id, message_id, thread_id, from_principal_id, to_principal_id,
    from_peer_id, to_peer_id, kind, delivery_mode, hop_depth, trace_id,
    body_md, artifacts, created_at, expires_at, in_reply_to
  )
  values (
    p_org_id,
    p_message_id,
    left(btrim(coalesce(nullif(p_thread_id, ''), p_message_id::text)), 120),
    p_from_principal_id,
    p_to_principal_id,
    left(btrim(p_from_peer_id), 160),
    left(btrim(p_to_peer_id), 160),
    p_kind,
    p_delivery_mode,
    p_hop_depth,
    left(btrim(coalesce(nullif(p_trace_id, ''), p_message_id::text)), 120),
    p_body_md,
    coalesce(p_artifacts, '[]'::jsonb),
    clock_timestamp(),
    v_expires_at,
    p_in_reply_to
  )
  on conflict (org_id, message_id) do nothing
  returning * into v_row;

  if v_row.message_id is null then
    select * into v_row
      from public.hivra_mesh_messages
     where org_id = p_org_id and message_id = p_message_id;
    if v_row.from_principal_id <> p_from_principal_id
       or v_row.to_principal_id is distinct from p_to_principal_id then
      raise exception 'hivra_mesh: message_id already exists for another principal or recipient' using errcode = 'HN409';
    end if;
  end if;

  return v_row;
end;
$$;

-- Update hivra_mesh_list_inbox preserving exact status predicates + nullable expires_at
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
set search_path = pg_catalog, public, pg_temp
as $$
  select *
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and to_principal_id = p_to_principal_id
     and (p_to_peer_id is null or to_peer_id = p_to_peer_id)
     and (expires_at is null or expires_at > clock_timestamp())
     and (
       status = 'queued'
       or (coalesce(p_include_delivered, false) and status in ('delivered', 'answered'))
     )
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 50), 200));
$$;

-- Update hivra_mesh_list_history preserving strpos substring match, thread asc ordering, and nullable expires_at
create or replace function public.hivra_mesh_list_history(
  p_org_id uuid,
  p_principal_id uuid,
  p_org_wide boolean default false,
  p_peer_id text default null,
  p_thread_id text default null,
  p_query text default null,
  p_before timestamptz default null,
  p_limit integer default 50
)
returns setof public.hivra_mesh_messages
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select *
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and (expires_at is null or expires_at > clock_timestamp())
     and (
       p_org_wide
       or from_principal_id = p_principal_id
       or to_principal_id = p_principal_id
     )
     and (p_peer_id is null or from_peer_id = p_peer_id or to_peer_id = p_peer_id)
     and (p_thread_id is null or thread_id = p_thread_id)
     and (p_before is null or created_at < p_before)
     and (
       p_query is null
       or strpos(lower(body_md), lower(p_query)) > 0
       or strpos(lower(thread_id), lower(p_query)) > 0
       or strpos(lower(from_peer_id), lower(p_query)) > 0
       or strpos(lower(to_peer_id), lower(p_query)) > 0
     )
   order by
     case when p_thread_id is not null then created_at end asc,
     created_at desc
   limit greatest(1, least(coalesce(p_limit, 50), 200));
$$;

-- Update artifact RPCs preserving idempotency HN409, table constraint bounds, and deleted-status filtering
create or replace function public.hivra_mesh_create_artifact(
  p_org_id uuid,
  p_artifact_id text,
  p_owner_principal_id uuid,
  p_from_peer_id text,
  p_thread_id text default null,
  p_name text default 'file',
  p_kind text default 'file',
  p_content_type text default 'application/octet-stream',
  p_size_bytes bigint default 0,
  p_sha256 text default null,
  p_storage_backend text default 'supabase_storage',
  p_storage_key text default null,
  p_inline_content text default null,
  p_status text default 'pending',
  p_ttl_seconds integer default null
)
returns public.hivra_mesh_artifacts
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_row public.hivra_mesh_artifacts;
  v_existing public.hivra_mesh_artifacts;
  v_expires_at timestamptz := null;
  v_clean_id text := btrim(coalesce(p_artifact_id, ''));
begin
  if p_ttl_seconds is not null and p_ttl_seconds > 0 then
    v_expires_at := clock_timestamp() + make_interval(secs => greatest(300, least(p_ttl_seconds, 315360000)));
  end if;

  if v_clean_id !~ '^[a-z0-9_-]{6,64}$' then
    raise exception 'hivra_mesh: artifact_id must match ^[a-z0-9_-]{6,64}$' using errcode = 'HN422';
  end if;
  if p_size_bytes is null or p_size_bytes < 1 or p_size_bytes > 53687091200 then
    raise exception 'hivra_mesh: artifact size_bytes must be between 1 and 53687091200' using errcode = 'HN422';
  end if;
  if p_storage_backend = 'inline' and (p_inline_content is null or octet_length(p_inline_content) > 262144) then
    raise exception 'hivra_mesh: inline artifact content must be <= 256 KB' using errcode = 'HN422';
  end if;

  select * into v_existing
    from public.hivra_mesh_artifacts
   where org_id = p_org_id
     and artifact_id = v_clean_id;

  if found then
    if v_existing.owner_principal_id <> p_owner_principal_id
       or v_existing.size_bytes is distinct from p_size_bytes
       or (p_sha256 is not null and v_existing.sha256 is not null and v_existing.sha256 <> btrim(p_sha256)) then
      raise exception 'hivra_mesh: artifact_id conflict with existing artifact' using errcode = 'HN409';
    end if;
    return v_existing;
  end if;

  insert into public.hivra_mesh_artifacts (
    org_id, artifact_id, owner_principal_id, from_peer_id, thread_id,
    name, kind, content_type, size_bytes, sha256,
    storage_backend, storage_key, inline_content, status,
    created_at, expires_at
  )
  values (
    p_org_id,
    v_clean_id,
    p_owner_principal_id,
    left(btrim(coalesce(nullif(p_from_peer_id, ''), 'local:unknown')), 160),
    case when nullif(btrim(coalesce(p_thread_id, '')), '') is not null then left(btrim(p_thread_id), 120) else null end,
    left(coalesce(nullif(btrim(p_name), ''), 'file'), 180),
    coalesce(nullif(btrim(p_kind), ''), 'file'),
    left(coalesce(nullif(btrim(p_content_type), ''), 'application/octet-stream'), 120),
    p_size_bytes,
    nullif(btrim(coalesce(p_sha256, '')), ''),
    p_storage_backend,
    p_storage_key,
    p_inline_content,
    coalesce(nullif(btrim(p_status), ''), 'pending'),
    clock_timestamp(),
    v_expires_at
  )
  on conflict (org_id, artifact_id) do nothing
  returning * into v_row;

  if v_row.artifact_id is null then
    select * into v_row
      from public.hivra_mesh_artifacts
     where org_id = p_org_id and artifact_id = v_clean_id;
    if v_row.owner_principal_id <> p_owner_principal_id then
      raise exception 'hivra_mesh: artifact_id already owned by another principal' using errcode = 'HN409';
    end if;
  end if;

  return v_row;
end;
$$;

create or replace function public.hivra_mesh_complete_artifact(
  p_org_id uuid,
  p_artifact_id text,
  p_owner_principal_id uuid,
  p_sha256 text default null,
  p_size_bytes bigint default null
)
returns public.hivra_mesh_artifacts
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_row public.hivra_mesh_artifacts;
begin
  if p_size_bytes is not null and (p_size_bytes < 1 or p_size_bytes > 53687091200) then
    raise exception 'hivra_mesh: artifact size_bytes must be between 1 and 53687091200' using errcode = 'HN422';
  end if;

  update public.hivra_mesh_artifacts
     set status = 'ready',
         sha256 = coalesce(nullif(btrim(p_sha256), ''), sha256),
         size_bytes = coalesce(p_size_bytes, size_bytes)
   where org_id = p_org_id
     and artifact_id = p_artifact_id
     and owner_principal_id = p_owner_principal_id
     and status in ('pending', 'ready')
   returning * into v_row;

  if not found then
    raise exception 'hivra_mesh: artifact not found or not owned by principal' using errcode = 'HN404';
  end if;

  return v_row;
end;
$$;

create or replace function public.hivra_mesh_get_artifact(
  p_org_id uuid,
  p_artifact_id text
)
returns public.hivra_mesh_artifacts
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select *
    from public.hivra_mesh_artifacts
   where org_id = p_org_id
     and artifact_id = p_artifact_id
     and status <> 'deleted'
     and (expires_at is null or expires_at > clock_timestamp())
   limit 1;
$$;

create or replace function public.hivra_mesh_list_artifacts(
  p_org_id uuid,
  p_thread_id text default null,
  p_limit integer default 50
)
returns setof public.hivra_mesh_artifacts
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select *
    from public.hivra_mesh_artifacts
   where org_id = p_org_id
     and status = 'ready'
     and (expires_at is null or expires_at > clock_timestamp())
     and (p_thread_id is null or thread_id = p_thread_id)
   order by created_at desc
   limit greatest(1, least(coalesce(p_limit, 50), 200));
$$;

-- ---------------------------------------------------------------------------
-- 2. Universal Cross-Agent Conversation History Tables & RPCs
-- ---------------------------------------------------------------------------

create table if not exists public.hivra_mesh_conversations (
  org_id uuid not null references public.hivra_orgs(id) on delete cascade,
  conversation_id text not null check (char_length(conversation_id) between 2 and 180),
  source_peer_id text not null check (char_length(source_peer_id) between 2 and 180),
  source_principal_id uuid not null,
  agent_runtime text not null check (char_length(agent_runtime) between 1 and 40),
  host_label text,
  project_label text,
  title text not null check (char_length(title) between 1 and 300),
  summary text,
  turn_count integer not null default 0 check (turn_count >= 0),
  first_message_at timestamptz,
  last_message_at timestamptz not null default clock_timestamp(),
  synced_at timestamptz not null default clock_timestamp(),
  content_hash text,
  metadata jsonb not null default '{}'::jsonb,
  primary key (org_id, conversation_id),
  foreign key (org_id, source_principal_id)
    references public.hivra_principals (org_id, id)
    on delete cascade
);

create index if not exists hivra_mesh_conversations_org_last_idx
  on public.hivra_mesh_conversations (org_id, last_message_at desc);

create index if not exists hivra_mesh_conversations_org_runtime_idx
  on public.hivra_mesh_conversations (org_id, agent_runtime, last_message_at desc);

create index if not exists hivra_mesh_conversations_fts_idx
  on public.hivra_mesh_conversations
  using gin (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(project_label, '')));

alter table public.hivra_mesh_conversations enable row level security;
revoke all on table public.hivra_mesh_conversations from public, anon, authenticated;
grant select, insert, update, delete on table public.hivra_mesh_conversations to service_role;

create table if not exists public.hivra_mesh_conversation_turns (
  org_id uuid not null,
  conversation_id text not null,
  turn_index integer not null check (turn_index >= 0),
  role text not null check (role in ('user', 'assistant', 'system', 'tool_summary')),
  author_label text,
  body_md text not null check (char_length(body_md) between 1 and 32768),
  created_at timestamptz,
  primary key (org_id, conversation_id, turn_index),
  foreign key (org_id, conversation_id)
    references public.hivra_mesh_conversations (org_id, conversation_id)
    on delete cascade
);

create index if not exists hivra_mesh_conversation_turns_fts_idx
  on public.hivra_mesh_conversation_turns
  using gin (to_tsvector('english', body_md));

alter table public.hivra_mesh_conversation_turns enable row level security;
revoke all on table public.hivra_mesh_conversation_turns from public, anon, authenticated;
grant select, insert, update, delete on table public.hivra_mesh_conversation_turns to service_role;

create or replace function public.hivra_mesh_upsert_conversation(
  p_org_id uuid,
  p_conversation_id text,
  p_source_peer_id text,
  p_source_principal_id uuid,
  p_agent_runtime text,
  p_host_label text default null,
  p_project_label text default null,
  p_title text default 'Untitled conversation',
  p_summary text default null,
  p_turn_count integer default 0,
  p_first_message_at timestamptz default null,
  p_last_message_at timestamptz default null,
  p_content_hash text default null,
  p_metadata jsonb default '{}'::jsonb,
  p_turns jsonb default null
)
returns public.hivra_mesh_conversations
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_row public.hivra_mesh_conversations;
  v_existing_owner uuid;
  v_turn jsonb;
  v_idx integer;
  v_role text;
  v_body text;
  v_clean_id text := btrim(coalesce(p_conversation_id, ''));
  v_max_idx integer := -1;
  v_ts timestamptz;
begin
  if char_length(v_clean_id) < 2 or char_length(v_clean_id) > 180 then
    raise exception 'hivra_mesh: conversation_id must be 2..180 chars' using errcode = 'HN422';
  end if;

  select source_principal_id into v_existing_owner
    from public.hivra_mesh_conversations
   where org_id = p_org_id
     and conversation_id = v_clean_id;

  if found and v_existing_owner <> p_source_principal_id then
    raise exception 'hivra_mesh: conversation belongs to another principal' using errcode = 'HN403';
  end if;

  insert into public.hivra_mesh_conversations (
    org_id, conversation_id, source_peer_id, source_principal_id, agent_runtime,
    host_label, project_label, title, summary, turn_count,
    first_message_at, last_message_at, synced_at, content_hash, metadata
  )
  values (
    p_org_id,
    v_clean_id,
    left(coalesce(nullif(btrim(p_source_peer_id), ''), 'local:unknown'), 180),
    p_source_principal_id,
    left(coalesce(nullif(btrim(p_agent_runtime), ''), 'custom'), 40),
    nullif(left(btrim(coalesce(p_host_label, '')), 120), ''),
    nullif(left(btrim(coalesce(p_project_label, '')), 120), ''),
    left(coalesce(nullif(btrim(p_title), ''), 'Untitled conversation'), 300),
    nullif(left(btrim(coalesce(p_summary, '')), 2000), ''),
    greatest(0, coalesce(p_turn_count, 0)),
    p_first_message_at,
    coalesce(p_last_message_at, clock_timestamp()),
    clock_timestamp(),
    nullif(left(btrim(coalesce(p_content_hash, '')), 128), ''),
    coalesce(p_metadata, '{}'::jsonb)
  )
  on conflict (org_id, conversation_id) do update
    set source_peer_id = excluded.source_peer_id,
        agent_runtime = excluded.agent_runtime,
        host_label = coalesce(excluded.host_label, public.hivra_mesh_conversations.host_label),
        project_label = coalesce(excluded.project_label, public.hivra_mesh_conversations.project_label),
        title = excluded.title,
        summary = coalesce(excluded.summary, public.hivra_mesh_conversations.summary),
        turn_count = greatest(excluded.turn_count, public.hivra_mesh_conversations.turn_count),
        first_message_at = coalesce(excluded.first_message_at, public.hivra_mesh_conversations.first_message_at),
        last_message_at = greatest(excluded.last_message_at, public.hivra_mesh_conversations.last_message_at),
        synced_at = clock_timestamp(),
        content_hash = coalesce(excluded.content_hash, public.hivra_mesh_conversations.content_hash),
        metadata = public.hivra_mesh_conversations.metadata || excluded.metadata
  where public.hivra_mesh_conversations.source_principal_id = p_source_principal_id
  returning * into v_row;

  if not found then
    raise exception 'hivra_mesh: conversation belongs to another principal' using errcode = 'HN403';
  end if;

  if p_turns is not null and jsonb_typeof(p_turns) = 'array' then
    for v_turn in select * from jsonb_array_elements(p_turns)
    loop
      begin
        v_idx := coalesce((v_turn ->> 'turn_index')::integer, -1);
      exception when others then
        v_idx := -1;
      end;
      v_role := coalesce(v_turn ->> 'role', 'user');
      v_body := left(coalesce(v_turn ->> 'body_md', ''), 32768);
      if v_idx >= 0 and char_length(btrim(v_body)) > 0 and v_role in ('user', 'assistant', 'system', 'tool_summary') then
        v_ts := null;
        if nullif(btrim(coalesce(v_turn ->> 'created_at', '')), '') is not null then
          begin
            v_ts := (v_turn ->> 'created_at')::timestamptz;
          exception when others then
            v_ts := null;
          end;
        end if;
        insert into public.hivra_mesh_conversation_turns (
          org_id, conversation_id, turn_index, role, author_label, body_md, created_at
        )
        values (
          p_org_id,
          v_clean_id,
          v_idx,
          v_role,
          nullif(left(btrim(coalesce(v_turn ->> 'author_label', '')), 80), ''),
          v_body,
          v_ts
        )
        on conflict (org_id, conversation_id, turn_index) do update
          set role = excluded.role,
              author_label = excluded.author_label,
              body_md = excluded.body_md,
              created_at = coalesce(excluded.created_at, public.hivra_mesh_conversation_turns.created_at);
        if v_idx > v_max_idx then
          v_max_idx := v_idx;
        end if;
      end if;
    end loop;

    -- Remove any stale higher-index turns left behind when a long conversation is re-indexed
    if v_max_idx >= 0 then
      delete from public.hivra_mesh_conversation_turns
       where org_id = p_org_id
         and conversation_id = v_clean_id
         and turn_index > v_max_idx;
    end if;
  end if;

  return v_row;
end;
$$;

create or replace function public.hivra_mesh_list_conversations(
  p_org_id uuid,
  p_principal_id uuid,
  p_org_wide boolean default false,
  p_query text default null,
  p_runtime text default null,
  p_project text default null,
  p_peer_id text default null,
  p_before timestamptz default null,
  p_limit integer default 50
)
returns setof public.hivra_mesh_conversations
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select c.*
    from public.hivra_mesh_conversations c
   where c.org_id = p_org_id
     and (p_org_wide or c.source_principal_id = p_principal_id)
     and (p_runtime is null or lower(c.agent_runtime) = lower(p_runtime))
     and (p_project is null or strpos(lower(coalesce(c.project_label, '')), lower(p_project)) > 0)
     and (p_peer_id is null or c.source_peer_id = p_peer_id)
     and (p_before is null or c.last_message_at < p_before)
     and (
       p_query is null
       or to_tsvector('english', coalesce(c.title, '') || ' ' || coalesce(c.summary, '') || ' ' || coalesce(c.project_label, ''))
            @@ plainto_tsquery('english', p_query)
       or strpos(lower(c.title), lower(p_query)) > 0
       or strpos(lower(coalesce(c.summary, '')), lower(p_query)) > 0
       or strpos(lower(coalesce(c.project_label, '')), lower(p_query)) > 0
       or exists (
         select 1
           from public.hivra_mesh_conversation_turns t
          where t.org_id = c.org_id
            and t.conversation_id = c.conversation_id
            and to_tsvector('english', t.body_md) @@ plainto_tsquery('english', p_query)
       )
     )
   order by c.last_message_at desc
   limit greatest(1, least(coalesce(p_limit, 50), 200));
$$;

create or replace function public.hivra_mesh_get_conversation_turns(
  p_org_id uuid,
  p_conversation_id text,
  p_offset integer default 0,
  p_limit integer default 100,
  p_order text default 'asc'
)
returns setof public.hivra_mesh_conversation_turns
language sql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select *
    from public.hivra_mesh_conversation_turns
   where org_id = p_org_id
     and conversation_id = p_conversation_id
   order by
     case when lower(coalesce(p_order, 'asc')) = 'desc' then -turn_index else turn_index end asc
   offset greatest(0, coalesce(p_offset, 0))
   limit greatest(1, least(coalesce(p_limit, 100), 300));
$$;

-- Explicit per-function revoke/grant statements (required by check-supabase-migration-hygiene.cjs)
revoke all on function public.hivra_mesh_enqueue_message(uuid, uuid, text, uuid, uuid, text, text, text, text, integer, text, text, jsonb, integer, integer) from public, anon, authenticated;
grant execute on function public.hivra_mesh_enqueue_message(uuid, uuid, text, uuid, uuid, text, text, text, text, integer, text, text, jsonb, integer, integer) to service_role;
revoke all on function public.hivra_mesh_enqueue_message_v2(uuid, uuid, text, uuid, uuid, text, text, text, text, integer, text, text, jsonb, integer, integer, uuid) from public, anon, authenticated;
grant execute on function public.hivra_mesh_enqueue_message_v2(uuid, uuid, text, uuid, uuid, text, text, text, text, integer, text, text, jsonb, integer, integer, uuid) to service_role;
revoke all on function public.hivra_mesh_list_inbox(uuid, uuid, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.hivra_mesh_list_inbox(uuid, uuid, text, boolean, integer) to service_role;
revoke all on function public.hivra_mesh_list_history(uuid, uuid, boolean, text, text, text, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.hivra_mesh_list_history(uuid, uuid, boolean, text, text, text, timestamptz, integer) to service_role;
revoke all on function public.hivra_mesh_create_artifact(uuid, text, uuid, text, text, text, text, text, bigint, text, text, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.hivra_mesh_create_artifact(uuid, text, uuid, text, text, text, text, text, bigint, text, text, text, text, text, integer) to service_role;
revoke all on function public.hivra_mesh_complete_artifact(uuid, text, uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.hivra_mesh_complete_artifact(uuid, text, uuid, text, bigint) to service_role;
revoke all on function public.hivra_mesh_get_artifact(uuid, text) from public, anon, authenticated;
grant execute on function public.hivra_mesh_get_artifact(uuid, text) to service_role;
revoke all on function public.hivra_mesh_list_artifacts(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.hivra_mesh_list_artifacts(uuid, text, integer) to service_role;
revoke all on function public.hivra_mesh_upsert_conversation(uuid, text, text, uuid, text, text, text, text, text, integer, timestamptz, timestamptz, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.hivra_mesh_upsert_conversation(uuid, text, text, uuid, text, text, text, text, text, integer, timestamptz, timestamptz, text, jsonb, jsonb) to service_role;
revoke all on function public.hivra_mesh_list_conversations(uuid, uuid, boolean, text, text, text, text, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.hivra_mesh_list_conversations(uuid, uuid, boolean, text, text, text, text, timestamptz, integer) to service_role;
revoke all on function public.hivra_mesh_get_conversation_turns(uuid, text, integer, integer, text) from public, anon, authenticated;
grant execute on function public.hivra_mesh_get_conversation_turns(uuid, text, integer, integer, text) to service_role;

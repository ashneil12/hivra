-- Durable Agent Mesh History, Threading, and Binary/Video Mesh Artifacts.
--
-- Extends 20261204190000_local_cloud_agent_sync_and_mesh.sql:
-- 1. Increases default mesh message TTL from 15 minutes (900s) to 30 days (2592000s, max 90 days)
--    and adds in_reply_to threading + durable org/thread history queries.
-- 2. Adds hivra_mesh_artifacts metadata table, SECURITY DEFINER RPCs, and private
--    mesh-artifacts storage bucket (up to 500 MB per file for videos, media, and archives).
--
-- Access: service_role only. Row level security is enabled with no policy,
-- every API role is revoked, and service_role writes only via SECURITY DEFINER functions.
--
-- Class: additive, idempotent on re-run.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Durable Mesh Message History & Reply Threading
-- ---------------------------------------------------------------------------

alter table public.hivra_mesh_messages
  add column if not exists in_reply_to uuid;

create index if not exists hivra_mesh_messages_org_thread_created_idx
  on public.hivra_mesh_messages (org_id, thread_id, created_at asc);

create index if not exists hivra_mesh_messages_org_created_idx
  on public.hivra_mesh_messages (org_id, created_at desc);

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
  p_ttl_seconds integer default 2592000,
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
  v_ttl integer := greatest(60, least(coalesce(p_ttl_seconds, 2592000), 7776000));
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
  p_ttl_seconds integer default 2592000,
  p_max_per_hour integer default 60,
  p_in_reply_to uuid default null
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
  v_ttl integer := greatest(60, least(coalesce(p_ttl_seconds, 2592000), 7776000));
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
    org_id, message_id, thread_id, in_reply_to, from_principal_id, to_principal_id,
    from_peer_id, to_peer_id, kind, delivery_mode, hop_depth, trace_id,
    body_md, artifacts, status, created_at, expires_at
  ) values (
    p_org_id, p_message_id, left(btrim(p_thread_id), 120), p_in_reply_to,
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
     and (
       (status = 'queued' and expires_at > clock_timestamp())
       or (coalesce(p_include_delivered, false) and status in ('delivered', 'answered'))
     )
   order by created_at asc
   limit greatest(1, least(coalesce(p_limit, 50), 100));
$$;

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
set search_path = pg_catalog, public
as $$
  select *
    from public.hivra_mesh_messages
   where org_id = p_org_id
     and (
       coalesce(p_org_wide, false)
       or from_principal_id = p_principal_id
       or to_principal_id = p_principal_id
     )
     and (p_peer_id is null or from_peer_id = p_peer_id or to_peer_id = p_peer_id)
     and (p_thread_id is null or thread_id = p_thread_id)
     and (
       p_query is null
       or btrim(p_query) = ''
       or strpos(lower(body_md), lower(btrim(p_query))) > 0
     )
     and (p_before is null or created_at < p_before)
   order by
     case when p_thread_id is not null then created_at end asc,
     case when p_thread_id is null then created_at end desc
   limit greatest(1, least(coalesce(p_limit, 50), 200));
$$;

-- ---------------------------------------------------------------------------
-- 2. Cloud Mesh Artifacts (Videos, Images, Audio, Archives, Files up to 500 MB)
-- ---------------------------------------------------------------------------

create table if not exists public.hivra_mesh_artifacts (
  org_id uuid not null,
  artifact_id text not null check (artifact_id ~ '^[a-z0-9_-]{6,64}$'),
  owner_principal_id uuid not null,
  from_peer_id text not null check (char_length(btrim(from_peer_id)) between 1 and 160),
  thread_id text,
  name text not null check (char_length(btrim(name)) between 1 and 180),
  kind text not null default 'file' check (kind in ('file', 'diff', 'media', 'video', 'image', 'audio', 'snippet', 'archive')),
  content_type text not null default 'application/octet-stream' check (char_length(btrim(content_type)) between 1 and 120),
  size_bytes bigint not null check (size_bytes between 1 and 524288000),
  sha256 text,
  storage_backend text not null check (storage_backend in ('supabase_storage', 'r2', 'inline')),
  storage_key text,
  inline_content text check (inline_content is null or octet_length(inline_content) <= 262144),
  status text not null default 'pending' check (status in ('pending', 'ready', 'deleted')),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  primary key (org_id, artifact_id),
  foreign key (org_id, owner_principal_id)
    references public.hivra_principals (org_id, id) on delete cascade
);

create index if not exists hivra_mesh_artifacts_org_created_idx
  on public.hivra_mesh_artifacts (org_id, created_at desc);

create index if not exists hivra_mesh_artifacts_org_thread_created_idx
  on public.hivra_mesh_artifacts (org_id, thread_id, created_at desc);

alter table public.hivra_mesh_artifacts enable row level security;
revoke all on table public.hivra_mesh_artifacts from public, anon, authenticated;
grant select on table public.hivra_mesh_artifacts to service_role;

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
  p_ttl_seconds integer default 2592000
)
returns public.hivra_mesh_artifacts
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_existing public.hivra_mesh_artifacts;
  v_row public.hivra_mesh_artifacts;
  v_now timestamptz := clock_timestamp();
  v_ttl integer := greatest(300, least(coalesce(p_ttl_seconds, 2592000), 7776000));
begin
  if p_artifact_id is null or p_artifact_id !~ '^[a-z0-9_-]{6,64}$' then
    raise exception 'hivra_mesh: invalid artifact_id' using errcode = 'HN422';
  end if;
  if p_size_bytes is null or p_size_bytes < 1 or p_size_bytes > 524288000 then
    raise exception 'hivra_mesh: artifact size_bytes must be between 1 and 524288000' using errcode = 'HN422';
  end if;

  select * into v_existing
    from public.hivra_mesh_artifacts
   where org_id = p_org_id
     and artifact_id = p_artifact_id;

  if found then
    if v_existing.owner_principal_id = p_owner_principal_id
       and (p_sha256 is null or v_existing.sha256 is null or v_existing.sha256 = p_sha256)
       and v_existing.size_bytes = p_size_bytes then
      return v_existing;
    end if;
    raise exception 'hivra_mesh: artifact_id already exists with different content or owner' using errcode = 'HN409';
  end if;

  insert into public.hivra_mesh_artifacts (
    org_id, artifact_id, owner_principal_id, from_peer_id, thread_id,
    name, kind, content_type, size_bytes, sha256,
    storage_backend, storage_key, inline_content, status,
    created_at, expires_at
  ) values (
    p_org_id, p_artifact_id, p_owner_principal_id,
    left(btrim(coalesce(p_from_peer_id, 'unknown')), 160),
    nullif(left(btrim(coalesce(p_thread_id, '')), 120), ''),
    left(btrim(coalesce(p_name, 'file')), 180),
    coalesce(nullif(lower(btrim(p_kind)), ''), 'file'),
    left(btrim(coalesce(p_content_type, 'application/octet-stream')), 120),
    p_size_bytes,
    nullif(left(btrim(coalesce(p_sha256, '')), 128), ''),
    p_storage_backend,
    nullif(left(btrim(coalesce(p_storage_key, '')), 512), ''),
    p_inline_content,
    coalesce(nullif(lower(btrim(p_status)), ''), 'pending'),
    v_now,
    v_now + make_interval(secs => v_ttl)
  )
  returning * into v_row;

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
set search_path = pg_catalog, public
as $$
declare
  v_row public.hivra_mesh_artifacts;
begin
  update public.hivra_mesh_artifacts
     set status = 'ready',
         sha256 = coalesce(nullif(left(btrim(coalesce(p_sha256, '')), 128), ''), sha256),
         size_bytes = coalesce(p_size_bytes, size_bytes)
   where org_id = p_org_id
     and artifact_id = p_artifact_id
     and owner_principal_id = p_owner_principal_id
     and status in ('pending', 'ready')
  returning * into v_row;

  if not found then
    raise exception 'hivra_mesh: artifact not found' using errcode = 'HN404';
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
set search_path = pg_catalog, public
as $$
  select *
    from public.hivra_mesh_artifacts
   where org_id = p_org_id
     and artifact_id = p_artifact_id
     and status <> 'deleted'
     and expires_at > clock_timestamp()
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
set search_path = pg_catalog, public
as $$
  select *
    from public.hivra_mesh_artifacts
   where org_id = p_org_id
     and status = 'ready'
     and expires_at > clock_timestamp()
     and (p_thread_id is null or thread_id = p_thread_id)
   order by created_at desc
   limit greatest(1, least(coalesce(p_limit, 50), 100));
$$;

-- ---------------------------------------------------------------------------
-- 3. Private Storage Bucket for Large Binary / Video Mesh Artifacts
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit)
    values ('mesh-artifacts', 'mesh-artifacts', false, 524288000)
    on conflict (id) do update
       set public = false,
           file_size_limit = 524288000;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 4. Function permissions: service_role only
-- ---------------------------------------------------------------------------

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

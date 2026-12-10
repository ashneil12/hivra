-- Agent Mesh Self-Join (1-Click Device-Code Approval) & Instant Peer Removal.
--
-- Adds:
-- 1. public.hivra_mesh_join_requests table + SECURITY DEFINER RPCs so any remote/cloud
--    agent can initiate joining itself, present a 1-click browser approval URL (or code
--    approved by an existing agent), and receive its single-use join nonce automatically.
-- 2. public.hivra_mesh_remove_presence RPC so removing/revoking a peer immediately clears
--    its live presence rows.
--
-- Access: service_role only. Row level security is enabled with no policy,
-- every API role is revoked, and service_role writes only via SECURITY DEFINER functions.
--
-- Class: additive, idempotent on re-run.

set local lock_timeout = '5s';

create table if not exists public.hivra_mesh_join_requests (
  request_id uuid primary key,
  user_code text not null unique check (user_code ~ '^[A-Z0-9]{4}-[A-Z0-9]{4}$'),
  poll_token_hash text not null check (poll_token_hash ~ '^[a-f0-9]{64}$'),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  runtime text not null check (char_length(btrim(runtime)) between 1 and 64),
  alias text check (alias is null or char_length(btrim(alias)) between 1 and 64),
  location text not null default 'cloud' check (location in ('local', 'cloud')),
  status text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'expired', 'consumed')),
  approved_by_user_id text,
  approved_org_id uuid,
  approved_principal_id uuid,
  approved_join_nonce text,
  approved_peer_id text,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  resolved_at timestamptz
);

create index if not exists hivra_mesh_join_requests_expires_idx
  on public.hivra_mesh_join_requests (expires_at);

create index if not exists hivra_mesh_join_requests_status_created_idx
  on public.hivra_mesh_join_requests (status, created_at desc);

alter table public.hivra_mesh_join_requests enable row level security;
revoke all on table public.hivra_mesh_join_requests from public, anon, authenticated;
grant select on table public.hivra_mesh_join_requests to service_role;

create or replace function public.hivra_mesh_create_join_request(
  p_request_id uuid,
  p_user_code text,
  p_poll_token_hash text,
  p_name text,
  p_runtime text,
  p_alias text default null,
  p_location text default 'cloud',
  p_ttl_seconds integer default 600
)
returns public.hivra_mesh_join_requests
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_ttl integer := greatest(60, least(coalesce(p_ttl_seconds, 600), 900));
  v_row public.hivra_mesh_join_requests;
begin
  insert into public.hivra_mesh_join_requests (
    request_id, user_code, poll_token_hash, name, runtime, alias, location,
    status, created_at, expires_at
  ) values (
    p_request_id,
    upper(btrim(p_user_code)),
    lower(btrim(p_poll_token_hash)),
    left(btrim(coalesce(p_name, 'Agent')), 120),
    lower(left(btrim(coalesce(p_runtime, 'custom')), 64)),
    nullif(left(btrim(coalesce(p_alias, '')), 64), ''),
    case when p_location = 'local' then 'local' else 'cloud' end,
    'pending',
    v_now,
    v_now + make_interval(secs => v_ttl)
  )
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.hivra_mesh_lookup_join_request_by_code(
  p_user_code text
)
returns table (
  request_id uuid,
  user_code text,
  name text,
  runtime text,
  alias text,
  location text,
  status text,
  created_at timestamptz,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_code text := upper(btrim(coalesce(p_user_code, '')));
  v_now timestamptz := clock_timestamp();
begin
  update public.hivra_mesh_join_requests
     set status = 'expired',
         resolved_at = coalesce(resolved_at, v_now)
   where public.hivra_mesh_join_requests.user_code = v_code
     and public.hivra_mesh_join_requests.status = 'pending'
     and public.hivra_mesh_join_requests.expires_at <= v_now;

  return query
    select r.request_id, r.user_code, r.name, r.runtime, r.alias, r.location, r.status, r.created_at, r.expires_at
      from public.hivra_mesh_join_requests r
     where r.user_code = v_code
     limit 1;
end;
$$;

create or replace function public.hivra_mesh_resolve_join_request(
  p_user_code text,
  p_decision text,
  p_user_id text,
  p_org_id uuid default null,
  p_principal_id uuid default null,
  p_join_nonce text default null,
  p_peer_id text default null
)
returns public.hivra_mesh_join_requests
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_code text := upper(btrim(coalesce(p_user_code, '')));
  v_now timestamptz := clock_timestamp();
  v_existing public.hivra_mesh_join_requests;
  v_row public.hivra_mesh_join_requests;
begin
  if p_decision is null or p_decision not in ('approved', 'denied') then
    raise exception 'hivra_mesh: decision must be approved or denied' using errcode = 'HN422';
  end if;

  select * into v_existing
    from public.hivra_mesh_join_requests
   where user_code = v_code
   for update;

  if not found then
    raise exception 'hivra_mesh: join request not found' using errcode = 'HN404';
  end if;

  if v_existing.status <> 'pending' then
    raise exception 'hivra_mesh: join request already resolved' using errcode = 'HN409';
  end if;

  if v_existing.expires_at <= v_now then
    update public.hivra_mesh_join_requests
       set status = 'expired',
           resolved_at = v_now
     where request_id = v_existing.request_id;
    raise exception 'hivra_mesh: join request expired' using errcode = 'HN409';
  end if;

  update public.hivra_mesh_join_requests
     set status = p_decision,
         approved_by_user_id = p_user_id,
         approved_org_id = case when p_decision = 'approved' then p_org_id else null end,
         approved_principal_id = case when p_decision = 'approved' then p_principal_id else null end,
         approved_join_nonce = case when p_decision = 'approved' then p_join_nonce else null end,
         approved_peer_id = case when p_decision = 'approved' then p_peer_id else null end,
         resolved_at = v_now
   where request_id = v_existing.request_id
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.hivra_mesh_poll_join_request(
  p_request_id uuid,
  p_poll_token_hash text
)
returns table (
  request_id uuid,
  status text,
  approved_org_id uuid,
  approved_principal_id uuid,
  approved_join_nonce text,
  approved_peer_id text,
  name text,
  runtime text,
  alias text,
  location text,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_hash text := lower(btrim(coalesce(p_poll_token_hash, '')));
  v_row public.hivra_mesh_join_requests;
begin
  select * into v_row
    from public.hivra_mesh_join_requests
   where public.hivra_mesh_join_requests.request_id = p_request_id
   for update;

  if not found or v_row.poll_token_hash <> v_hash then
    raise exception 'hivra_mesh: join request not found or unauthorized' using errcode = 'HN404';
  end if;

  if v_row.status = 'pending' and v_row.expires_at <= v_now then
    update public.hivra_mesh_join_requests
       set status = 'expired',
           resolved_at = v_now
     where public.hivra_mesh_join_requests.request_id = v_row.request_id
    returning * into v_row;
  elsif v_row.status = 'approved' then
    -- Single-read consume: return the join nonce once and clear it immediately.
    update public.hivra_mesh_join_requests
       set status = 'consumed',
           approved_join_nonce = null
     where public.hivra_mesh_join_requests.request_id = v_row.request_id;
  end if;

  return query
    select
      v_row.request_id,
      v_row.status,
      v_row.approved_org_id,
      v_row.approved_principal_id,
      v_row.approved_join_nonce,
      v_row.approved_peer_id,
      v_row.name,
      v_row.runtime,
      v_row.alias,
      v_row.location,
      v_row.expires_at;
end;
$$;

create or replace function public.hivra_mesh_remove_presence(
  p_org_id uuid,
  p_principal_id uuid default null,
  p_peer_id text default null
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_count integer := 0;
begin
  if p_principal_id is null and (p_peer_id is null or btrim(p_peer_id) = '') then
    raise exception 'hivra_mesh: principal_id or peer_id is required' using errcode = 'HN422';
  end if;

  delete from public.hivra_mesh_presence
   where org_id = p_org_id
     and (p_principal_id is null or principal_id = p_principal_id)
     and (p_peer_id is null or btrim(p_peer_id) = '' or peer_id = btrim(p_peer_id));

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.hivra_mesh_create_join_request(uuid, text, text, text, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.hivra_mesh_create_join_request(uuid, text, text, text, text, text, text, integer) to service_role;
revoke all on function public.hivra_mesh_lookup_join_request_by_code(text) from public, anon, authenticated;
grant execute on function public.hivra_mesh_lookup_join_request_by_code(text) to service_role;
revoke all on function public.hivra_mesh_resolve_join_request(text, text, text, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.hivra_mesh_resolve_join_request(text, text, text, uuid, uuid, text, text) to service_role;
revoke all on function public.hivra_mesh_poll_join_request(uuid, text) from public, anon, authenticated;
grant execute on function public.hivra_mesh_poll_join_request(uuid, text) to service_role;
revoke all on function public.hivra_mesh_remove_presence(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.hivra_mesh_remove_presence(uuid, uuid, text) to service_role;

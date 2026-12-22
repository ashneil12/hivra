-- Red-Team Surface 1 follow-up (#276 / PR #201):
-- Push optional owner_principal_id filtering into public.hivra_mesh_list_artifacts
-- so high-traffic team orgs cannot crowd out a caller's older artifacts within
-- the requested LIMIT window while preserving backward compatibility for 3-arg callers.

set local lock_timeout = '5s';

create index if not exists hivra_mesh_artifacts_org_owner_created_idx
  on public.hivra_mesh_artifacts (org_id, owner_principal_id, created_at desc, artifact_id desc)
  where status = 'ready';

drop function if exists public.hivra_mesh_list_artifacts(uuid, text, integer);

create or replace function public.hivra_mesh_list_artifacts(
  p_org_id uuid,
  p_thread_id text default null,
  p_limit integer default 50,
  p_owner_principal_id uuid default null
)
returns setof public.hivra_mesh_artifacts
language sql
security definer
set search_path = pg_catalog, pg_temp
as $$
  select *
    from public.hivra_mesh_artifacts
   where org_id = p_org_id
     and status = 'ready'
     and (expires_at is null or expires_at > clock_timestamp())
     and (p_thread_id is null or thread_id = p_thread_id)
     and (p_owner_principal_id is null or owner_principal_id = p_owner_principal_id)
   order by created_at desc, artifact_id desc
   limit greatest(1, least(coalesce(p_limit, 50), 200));
$$;

revoke all on function public.hivra_mesh_list_artifacts(uuid, text, integer, uuid) from public, anon, authenticated;
grant execute on function public.hivra_mesh_list_artifacts(uuid, text, integer, uuid) to service_role;

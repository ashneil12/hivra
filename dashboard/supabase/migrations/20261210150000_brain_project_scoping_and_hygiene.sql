-- Shared Memory v2: first-class project scoping, memory_scope hygiene, per-project
-- OptMem episode rollups, ranked cross-project recall, and conversation archive stats.
--
-- Append-only migration. Preserves all prior RLS, grants, optimistic concurrency,
-- and backward-compatible RPC defaults.

-- ---------------------------------------------------------------------------
-- 1. Helper: normalize project slug safely in SQL
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_normalize_project_slug(p_raw text)
returns text
language plpgsql
immutable
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v text;
begin
  if p_raw is null then
    return null;
  end if;
  v := lower(btrim(p_raw));
  v := regexp_replace(v, '\.git$', '');
  v := regexp_replace(v, '[^a-z0-9._-]+', '-', 'g');
  v := regexp_replace(v, '-+', '-', 'g');
  v := regexp_replace(v, '^[-.]+|[-.]+$', '', 'g');
  v := left(v, 64);
  if v = '' or v !~ '^[a-z0-9][a-z0-9._-]{0,63}$' then
    return null;
  end if;
  return v;
end;
$$;

revoke all on function public.hivra_brain_normalize_project_slug(text) from public, anon, authenticated;
grant execute on function public.hivra_brain_normalize_project_slug(text) to service_role;

-- ---------------------------------------------------------------------------
-- 2. Add memory_scope, project_slug, expires_at to hivra_brain_pages
--    and project_slug to hivra_brain_episodes
-- ---------------------------------------------------------------------------

alter table public.hivra_brain_pages
  add column if not exists memory_scope text not null default 'project'
    check (memory_scope in ('project', 'global', 'ephemeral')),
  add column if not exists project_slug text null
    check (project_slug is null or project_slug ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  add column if not exists expires_at timestamptz null;

create index if not exists idx_hivra_brain_pages_scope_project
  on public.hivra_brain_pages (org_id, memory_scope, project_slug, updated_at desc)
  where status = 'active';

alter table public.hivra_brain_episodes
  add column if not exists project_slug text null
    check (project_slug is null or project_slug ~ '^[a-z0-9][a-z0-9._-]{0,63}$');

create index if not exists idx_hivra_brain_episodes_project
  on public.hivra_brain_episodes (org_id, principal_id, project_slug, level, seq desc);

-- ---------------------------------------------------------------------------
-- 3. Safe one-time backfill & stale move-handoff cleanup
-- ---------------------------------------------------------------------------

-- 3a. Mark workflows/move-* handoffs as ephemeral and archive stale ones (>24h)
update public.hivra_brain_pages
   set memory_scope = 'ephemeral',
       expires_at = coalesce(expires_at, updated_at + interval '24 hours'),
       status = case when updated_at < now() - interval '24 hours' then 'archived' else status end,
       metadata = case
         when updated_at < now() - interval '24 hours'
         then jsonb_set(coalesce(metadata, '{}'::jsonb), '{workflowStatus}', '"done"'::jsonb, true)
         else metadata
       end
 where slug like 'workflows/move-%';

-- 3b. Mark explicit preference / identity / global-tagged pages as global
update public.hivra_brain_pages
   set memory_scope = 'global',
       project_slug = null
 where memory_scope <> 'ephemeral'
   and (
     page_type in ('preference', 'identity')
     or 'global' = any(tags)
   );

-- 3c. Backfill project_slug on checkpoint/<repo> and sessions/precompact-<repo>
update public.hivra_brain_pages
   set project_slug = public.hivra_brain_normalize_project_slug(
     case
       when slug like 'checkpoint/%' then substring(slug from 12)
       when slug like 'sessions/precompact-%' then substring(slug from 21)
       when coalesce(metadata->>'project_slug', '') <> '' then metadata->>'project_slug'
       when coalesce(metadata->>'repo', '') <> '' then metadata->>'repo'
       else null
     end
   )
 where memory_scope = 'project'
   and project_slug is null
   and (
     slug like 'checkpoint/%'
     or slug like 'sessions/precompact-%'
     or coalesce(metadata->>'project_slug', '') <> ''
     or coalesce(metadata->>'repo', '') <> ''
   );

-- 3d. Backfill project_slug on hivra_brain_episodes
update public.hivra_brain_episodes
   set project_slug = public.hivra_brain_normalize_project_slug(
     coalesce(
       nullif(btrim(coalesce(metadata->>'project_slug', '')), ''),
       nullif(btrim(coalesce(metadata->>'repo', '')), ''),
       (regexp_match(coalesce(summary_line, ''), '\[repo:([a-zA-Z0-9._-]+)\]'))[1],
       (regexp_match(coalesce(raw_content, ''), '\[repo:([a-zA-Z0-9._-]+)\]'))[1]
     )
   )
 where project_slug is null;

-- ---------------------------------------------------------------------------
-- 4. hivra_brain_put_page (extended with p_memory_scope, p_project_slug, p_expires_at)
-- ---------------------------------------------------------------------------

drop function if exists public.hivra_brain_put_page(
  uuid, text, text, text, text, text, text[], boolean, text, text, uuid, text, integer, jsonb, text
);

create or replace function public.hivra_brain_put_page(
  p_org_id uuid,
  p_source text,
  p_slug text,
  p_title text,
  p_body_md text,
  p_page_type text default 'note',
  p_tags text[] default '{}',
  p_pinned boolean default false,
  p_mode text default 'replace',
  p_change_reason text default null,
  p_actor_principal_id uuid default null,
  p_actor_user_id text default null,
  p_expected_revision integer default null,
  p_metadata jsonb default null,
  p_actor_label text default null,
  p_memory_scope text default null,
  p_project_slug text default null,
  p_expires_at timestamptz default null
)
returns public.hivra_brain_pages
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_source text := lower(btrim(coalesce(p_source, '')));
  v_slug text := lower(btrim(coalesce(p_slug, '')));
  v_title text := btrim(coalesce(p_title, ''));
  v_page_type text := coalesce(nullif(btrim(coalesce(p_page_type, '')), ''), 'note');
  v_tags text[] := coalesce(p_tags, '{}');
  v_pinned boolean := coalesce(p_pinned, false);
  v_mode text := coalesce(p_mode, 'replace');
  v_actor_label text := nullif(btrim(coalesce(p_actor_label, '')), '');
  v_existing public.hivra_brain_pages;
  v_page public.hivra_brain_pages;
  v_body text;
  v_metadata jsonb;
  v_max_pages integer;
  v_page_count integer;
  v_digest text;
  v_size integer;
  v_scope text;
  v_project text;
  v_expires_at timestamptz;
begin
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;
  if v_mode not in ('replace', 'append') then
    raise exception 'hivra_brain: mode must be replace or append' using errcode = 'HN422';
  end if;
  if p_body_md is null then
    raise exception 'hivra_brain: body_md is required' using errcode = 'HN422';
  end if;

  if p_memory_scope is not null and btrim(p_memory_scope) <> '' then
    v_scope := lower(btrim(p_memory_scope));
    if v_scope not in ('project', 'global', 'ephemeral') then
      raise exception 'hivra_brain: invalid memory_scope' using errcode = 'HN422';
    end if;
  elsif v_slug like 'workflows/move-%' then
    v_scope := 'ephemeral';
  elsif v_page_type in ('preference', 'identity') or 'global' = any(v_tags) then
    v_scope := 'global';
  else
    v_scope := 'project';
  end if;

  if v_scope = 'global' then
    v_project := null;
  else
    v_project := public.hivra_brain_normalize_project_slug(
      coalesce(
        nullif(btrim(coalesce(p_project_slug, '')), ''),
        nullif(btrim(coalesce(p_metadata->>'project_slug', '')), ''),
        nullif(btrim(coalesce(p_metadata->>'repo', '')), ''),
        case
          when v_slug like 'checkpoint/%' then substring(v_slug from 12)
          when v_slug like 'sessions/precompact-%' then substring(v_slug from 21)
          else null
        end
      )
    );
  end if;

  v_expires_at := coalesce(
    p_expires_at,
    case when v_scope = 'ephemeral' then clock_timestamp() + interval '24 hours' else null end
  );

  perform pg_advisory_xact_lock(hashtextextended('hivra_brain_pages:' || p_org_id::text, 0));

  select * into v_existing
    from public.hivra_brain_pages
   where org_id = p_org_id and source = v_source and slug = v_slug
   for update;

  if not found then
    if p_expected_revision is not null and p_expected_revision <> 0 then
      raise exception 'hivra_net: revision conflict (expected %, current 0)', p_expected_revision
        using errcode = 'HN409';
    end if;

    select coalesce((select max_pages from public.hivra_org_brain_config where org_id = p_org_id), 2000)
      into v_max_pages;
    select count(*) into v_page_count
      from public.hivra_brain_pages
     where org_id = p_org_id;

    if v_page_count >= v_max_pages then
      raise exception 'hivra_brain: organization page limit (%) reached', v_max_pages using errcode = 'HN422';
    end if;

    v_metadata := coalesce(p_metadata, '{}'::jsonb);

    insert into public.hivra_brain_pages (
      org_id, source, slug, title, page_type, tags, body_md, pinned, status,
      revision, created_by_principal_id, created_by_user_id,
      updated_by_principal_id, updated_by_user_id, metadata, actor_label,
      memory_scope, project_slug, expires_at
    ) values (
      p_org_id, v_source, v_slug, v_title, v_page_type, v_tags, p_body_md,
      v_pinned, 'active', 1, p_actor_principal_id, p_actor_user_id,
      p_actor_principal_id, p_actor_user_id, v_metadata, v_actor_label,
      v_scope, v_project, v_expires_at
    )
    returning * into v_page;
  else
    if p_expected_revision is not null and v_existing.revision <> p_expected_revision then
      raise exception 'hivra_net: revision conflict (expected %, current %)', p_expected_revision, v_existing.revision
        using errcode = 'HN409';
    end if;

    if v_mode = 'append' and char_length(v_existing.body_md) > 0 and char_length(p_body_md) > 0 then
      v_body := v_existing.body_md || E'\n\n' || p_body_md;
    elsif v_mode = 'append' and char_length(v_existing.body_md) > 0 then
      v_body := v_existing.body_md;
    else
      v_body := p_body_md;
    end if;

    v_metadata := coalesce(p_metadata, v_existing.metadata, '{}'::jsonb);

    update public.hivra_brain_pages
       set title = v_title,
           page_type = v_page_type,
           tags = v_tags,
           body_md = v_body,
           pinned = v_pinned,
           status = 'active',
           revision = v_existing.revision + 1,
           updated_by_principal_id = p_actor_principal_id,
           updated_by_user_id = p_actor_user_id,
           metadata = v_metadata,
           actor_label = v_actor_label,
           memory_scope = case
             when p_memory_scope is not null and btrim(p_memory_scope) <> '' then v_scope
             when v_slug like 'workflows/move-%' then 'ephemeral'
             when v_page_type in ('preference', 'identity') or 'global' = any(v_tags) then 'global'
             else coalesce(v_existing.memory_scope, v_scope)
           end,
           project_slug = case
             when (
               case
                 when p_memory_scope is not null and btrim(p_memory_scope) <> '' then v_scope
                 when v_slug like 'workflows/move-%' then 'ephemeral'
                 when v_page_type in ('preference', 'identity') or 'global' = any(v_tags) then 'global'
                 else coalesce(v_existing.memory_scope, v_scope)
               end
             ) = 'global' then null
             else coalesce(v_project, v_existing.project_slug)
           end,
           expires_at = case
             when p_expires_at is not null then p_expires_at
             when (
               case
                 when p_memory_scope is not null and btrim(p_memory_scope) <> '' then v_scope
                 when v_slug like 'workflows/move-%' then 'ephemeral'
                 when v_page_type in ('preference', 'identity') or 'global' = any(v_tags) then 'global'
                 else coalesce(v_existing.memory_scope, v_scope)
               end
             ) = 'ephemeral' then clock_timestamp() + interval '24 hours'
             else null
           end,
           updated_at = clock_timestamp()
     where id = v_existing.id
    returning * into v_page;
  end if;

  insert into public.hivra_brain_page_revisions (
    org_id, page_id, revision, source, slug, title, page_type, tags,
    body_md, pinned, status, change_reason, actor_principal_id, actor_user_id,
    metadata, actor_label
  ) values (
    v_page.org_id, v_page.id, v_page.revision, v_page.source, v_page.slug,
    v_page.title, v_page.page_type, v_page.tags, v_page.body_md,
    v_page.pinned, v_page.status, p_change_reason, p_actor_principal_id, p_actor_user_id,
    v_page.metadata, v_page.actor_label
  );

  v_digest := encode(sha256(convert_to(v_page.body_md, 'UTF8')), 'hex');
  v_size := octet_length(v_page.body_md);

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.page.put',
    p_actor_user_id,
    p_actor_principal_id,
    null,
    left(v_page.source || '/' || v_page.slug, 256),
    'allow',
    'brain:put',
    left(p_change_reason, 500),
    null,
    v_digest,
    v_size,
    jsonb_build_object(
      'pageId', v_page.id,
      'revision', v_page.revision,
      'mode', v_mode,
      'pinned', v_page.pinned,
      'memoryScope', v_page.memory_scope,
      'projectSlug', v_page.project_slug
    )
  );

  return v_page;
end;
$$;

revoke all on function public.hivra_brain_put_page(
  uuid, text, text, text, text, text, text[], boolean, text, text, uuid, text, integer, jsonb, text, text, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.hivra_brain_put_page(
  uuid, text, text, text, text, text, text[], boolean, text, text, uuid, text, integer, jsonb, text, text, text, timestamptz
) to service_role;

-- ---------------------------------------------------------------------------
-- 5. hivra_brain_brief (strictly project-scoped + global + 1-line other_projects)
-- ---------------------------------------------------------------------------

drop function if exists public.hivra_brain_brief(uuid, text[], integer);

create or replace function public.hivra_brain_brief(
  p_org_id uuid,
  p_sources text[],
  p_recent_limit integer default 15,
  p_project_slug text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_recent_limit, 15), 100));
  v_project text := public.hivra_brain_normalize_project_slug(p_project_slug);
  v_pinned jsonb;
  v_handoffs jsonb;
  v_apps jsonb;
  v_recent jsonb;
  v_other_projects jsonb;
begin
  if p_sources is null or coalesce(array_length(p_sources, 1), 0) = 0 then
    return jsonb_build_object(
      'pinned', '[]'::jsonb,
      'handoffs', '[]'::jsonb,
      'apps', '[]'::jsonb,
      'recent', '[]'::jsonb,
      'other_projects', '[]'::jsonb
    );
  end if;

  -- Pinned: current project (max 5) + global (max 5); when v_project is null, global first then newest across projects
  select coalesce(jsonb_agg(row_obj), '[]'::jsonb) into v_pinned
    from (
      select jsonb_build_object(
        'id', p.id,
        'org_id', p.org_id,
        'source', p.source,
        'slug', p.slug,
        'title', p.title,
        'page_type', p.page_type,
        'tags', p.tags,
        'body_md', p.body_md,
        'pinned', p.pinned,
        'status', p.status,
        'revision', p.revision,
        'created_by_principal_id', p.created_by_principal_id,
        'created_by_user_id', p.created_by_user_id,
        'updated_by_principal_id', p.updated_by_principal_id,
        'updated_by_user_id', p.updated_by_user_id,
        'metadata', p.metadata,
        'actor_label', p.actor_label,
        'memory_scope', p.memory_scope,
        'project_slug', p.project_slug,
        'expires_at', p.expires_at,
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) as row_obj
      from (
        (
          select p.*, 0 as bucket
            from public.hivra_brain_pages p
           where p.org_id = p_org_id
             and p.status = 'active'
             and p.memory_scope <> 'ephemeral'
             and (p.expires_at is null or p.expires_at > now())
             and p.pinned = true
             and p.source = any(p_sources)
             and p.memory_scope <> 'global'
             and (v_project is null or p.project_slug = v_project)
           order by p.updated_at desc
           limit least(v_limit, 5)
        )
        union all
        (
          select p.*, 1 as bucket
            from public.hivra_brain_pages p
           where p.org_id = p_org_id
             and p.status = 'active'
             and p.memory_scope <> 'ephemeral'
             and (
               p.memory_scope = 'global'
               or (
                 v_project is not null
                 and p.project_slug is null
                 and p.slug not like 'checkpoint/%'
                 and p.slug not like 'sessions/precompact-%'
               )
             )
             and (p.expires_at is null or p.expires_at > now())
             and p.pinned = true
             and p.source = any(p_sources)
           order by case when p.memory_scope = 'global' then 0 else 1 end asc, p.updated_at desc
           limit least(v_limit, 5)
        )
      ) p
      order by p.bucket asc, p.updated_at desc
      limit least(v_limit, 10)
    ) pinned_rows;

  -- Active handoffs: non-ephemeral, open/in_progress/blocked, scoped to current project or global
  select coalesce(jsonb_agg(row_obj), '[]'::jsonb) into v_handoffs
    from (
      select jsonb_build_object(
        'id', p.id,
        'org_id', p.org_id,
        'source', p.source,
        'slug', p.slug,
        'title', p.title,
        'page_type', p.page_type,
        'tags', p.tags,
        'body_md', p.body_md,
        'pinned', p.pinned,
        'status', p.status,
        'revision', p.revision,
        'created_by_principal_id', p.created_by_principal_id,
        'created_by_user_id', p.created_by_user_id,
        'updated_by_principal_id', p.updated_by_principal_id,
        'updated_by_user_id', p.updated_by_user_id,
        'metadata', p.metadata,
        'actor_label', p.actor_label,
        'memory_scope', p.memory_scope,
        'project_slug', p.project_slug,
        'expires_at', p.expires_at,
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) as row_obj
      from public.hivra_brain_pages p
      where p.org_id = p_org_id
        and p.status = 'active'
        and p.memory_scope <> 'ephemeral'
        and (p.expires_at is null or p.expires_at > now())
        and p.page_type = 'handoff'
        and coalesce(p.metadata->>'workflowStatus', 'open') in ('open', 'in_progress', 'blocked')
        and p.source = any(p_sources)
        and (
          v_project is null
          or p.memory_scope = 'global'
          or p.project_slug = v_project
        )
      order by p.updated_at desc
      limit 5
    ) handoff_rows;

  -- Connected apps
  select coalesce(jsonb_agg(row_obj), '[]'::jsonb) into v_apps
    from (
      select jsonb_build_object(
        'id', p.id,
        'org_id', p.org_id,
        'source', p.source,
        'slug', p.slug,
        'title', p.title,
        'page_type', p.page_type,
        'tags', p.tags,
        'body_md', p.body_md,
        'pinned', p.pinned,
        'status', p.status,
        'revision', p.revision,
        'created_by_principal_id', p.created_by_principal_id,
        'created_by_user_id', p.created_by_user_id,
        'updated_by_principal_id', p.updated_by_principal_id,
        'updated_by_user_id', p.updated_by_user_id,
        'metadata', p.metadata,
        'actor_label', p.actor_label,
        'memory_scope', p.memory_scope,
        'project_slug', p.project_slug,
        'expires_at', p.expires_at,
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) as row_obj
      from public.hivra_brain_pages p
      where p.org_id = p_org_id
        and p.status = 'active'
        and p.memory_scope <> 'ephemeral'
        and (p.expires_at is null or p.expires_at > now())
        and (p.page_type = 'app_context' or p.slug like 'apps/%')
        and p.source = any(p_sources)
      order by p.updated_at desc
      limit 10
    ) app_rows;

  -- Recent non-pinned pages (strictly current project when v_project is set)
  select coalesce(jsonb_agg(row_obj), '[]'::jsonb) into v_recent
    from (
      select jsonb_build_object(
        'id', p.id,
        'org_id', p.org_id,
        'source', p.source,
        'slug', p.slug,
        'title', p.title,
        'page_type', p.page_type,
        'tags', p.tags,
        'body_md', p.body_md,
        'pinned', p.pinned,
        'status', p.status,
        'revision', p.revision,
        'created_by_principal_id', p.created_by_principal_id,
        'created_by_user_id', p.created_by_user_id,
        'updated_by_principal_id', p.updated_by_principal_id,
        'updated_by_user_id', p.updated_by_user_id,
        'metadata', p.metadata,
        'actor_label', p.actor_label,
        'memory_scope', p.memory_scope,
        'project_slug', p.project_slug,
        'expires_at', p.expires_at,
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) as row_obj
      from public.hivra_brain_pages p
      where p.org_id = p_org_id
        and p.status = 'active'
        and p.memory_scope <> 'ephemeral'
        and (p.expires_at is null or p.expires_at > now())
        and p.pinned = false
        and p.page_type not in ('handoff', 'app_context')
        and p.slug not like 'apps/%'
        and p.source = any(p_sources)
        and (
          v_project is null
          or p.project_slug = v_project
        )
      order by p.updated_at desc
      limit v_limit
    ) recent_rows;

  -- Pointer index of OTHER projects in memory
  select coalesce(jsonb_agg(proj_obj), '[]'::jsonb) into v_other_projects
    from (
      select jsonb_build_object(
        'project_slug', p.project_slug,
        'page_count', count(*)::integer,
        'last_updated_at', max(p.updated_at)
      ) as proj_obj
      from public.hivra_brain_pages p
      where p.org_id = p_org_id
        and p.status = 'active'
        and p.memory_scope = 'project'
        and (p.expires_at is null or p.expires_at > now())
        and p.project_slug is not null
        and p.source = any(p_sources)
        and (v_project is null or p.project_slug <> v_project)
      group by p.project_slug
      order by max(p.updated_at) desc
      limit 20
    ) other_proj_rows;

  return jsonb_build_object(
    'pinned', v_pinned,
    'handoffs', v_handoffs,
    'apps', v_apps,
    'recent', v_recent,
    'other_projects', v_other_projects
  );
end;
$$;

revoke all on function public.hivra_brain_brief(uuid, text[], integer, text) from public, anon, authenticated;
grant execute on function public.hivra_brain_brief(uuid, text[], integer, text) to service_role;

-- ---------------------------------------------------------------------------
-- 6. Per-project OptMem episode append & view
-- ---------------------------------------------------------------------------

drop function if exists public.hivra_brain_append_episode(uuid, uuid, text, text, text[], jsonb);

create or replace function public.hivra_brain_append_episode(
  p_org_id uuid,
  p_principal_id uuid,
  p_raw_content text,
  p_summary_line text default null,
  p_tags text[] default '{}',
  p_metadata jsonb default '{}'::jsonb,
  p_project_slug text default null
)
returns public.hivra_brain_episodes
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_raw text := nullif(btrim(coalesce(p_raw_content, '')), '');
  v_project text;
  v_summary text;
  v_seq bigint;
  v_leaf public.hivra_brain_episodes;
  v_level integer := 0;
  v_threshold integer;
  v_unparented_count integer;
  v_c1 public.hivra_brain_episodes;
  v_c2 public.hivra_brain_episodes;
  v_parent_seq bigint;
  v_parent_id uuid;
  v_merged_summary text;
  v_merged_tags text[];
begin
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;
  if v_raw is null then
    raise exception 'hivra_brain: raw_content is required' using errcode = 'HN422';
  end if;

  v_project := public.hivra_brain_normalize_project_slug(
    coalesce(
      nullif(btrim(coalesce(p_project_slug, '')), ''),
      nullif(btrim(coalesce(p_metadata->>'project_slug', '')), ''),
      nullif(btrim(coalesce(p_metadata->>'repo', '')), ''),
      (regexp_match(coalesce(p_summary_line, ''), '\[repo:([a-zA-Z0-9._-]+)\]'))[1],
      (regexp_match(coalesce(v_raw, ''), '\[repo:([a-zA-Z0-9._-]+)\]'))[1]
    )
  );

  perform pg_advisory_xact_lock(
    hashtextextended('hivra_brain_episodes:' || p_org_id::text || ':' || p_principal_id::text, 0)
  );

  v_summary := coalesce(
    nullif(btrim(coalesce(p_summary_line, '')), ''),
    left(regexp_replace(v_raw, '\s+', ' ', 'g'), 140)
  );

  select coalesce(max(seq), 0) + 1 into v_seq
    from public.hivra_brain_episodes
   where org_id = p_org_id
     and principal_id = p_principal_id
     and level = 0;

  insert into public.hivra_brain_episodes (
    org_id, principal_id, parent_id, level, seq, summary_line,
    raw_content, child_count, tags, metadata, project_slug
  ) values (
    p_org_id, p_principal_id, null, 0, v_seq, v_summary,
    p_raw_content, 0, coalesce(p_tags, '{}'), coalesce(p_metadata, '{}'::jsonb), v_project
  )
  returning * into v_leaf;

  -- Partition incremental binary-tree merge strictly by project_slug so unrelated
  -- projects never blend into one L1..L4 summary node.
  while v_level < 24 loop
    v_threshold := case when v_level = 0 then 4 else 2 end;

    loop
      select count(*)::integer into v_unparented_count
        from public.hivra_brain_episodes
       where org_id = p_org_id
         and principal_id = p_principal_id
         and level = v_level
         and parent_id is null
         and coalesce(project_slug, '') = coalesce(v_project, '');

      exit when v_unparented_count < v_threshold;

      select * into v_c1
        from public.hivra_brain_episodes
       where org_id = p_org_id
         and principal_id = p_principal_id
         and level = v_level
         and parent_id is null
         and coalesce(project_slug, '') = coalesce(v_project, '')
       order by seq asc
       limit 1;

      select * into v_c2
        from public.hivra_brain_episodes
       where org_id = p_org_id
         and principal_id = p_principal_id
         and level = v_level
         and parent_id is null
         and coalesce(project_slug, '') = coalesce(v_project, '')
         and id <> v_c1.id
       order by seq asc
       limit 1;

      exit when v_c1.id is null or v_c2.id is null;

      select coalesce(max(seq), 0) + 1 into v_parent_seq
        from public.hivra_brain_episodes
       where org_id = p_org_id
         and principal_id = p_principal_id
         and level = v_level + 1;

      v_merged_summary := left(v_c1.summary_line || ' | ' || v_c2.summary_line, 280);
      select coalesce(array_agg(distinct t), '{}') into v_merged_tags
        from unnest(coalesce(v_c1.tags, '{}') || coalesce(v_c2.tags, '{}')) t;

      insert into public.hivra_brain_episodes (
        org_id, principal_id, parent_id, level, seq, summary_line,
        raw_content, child_count, tags, metadata, project_slug
      ) values (
        p_org_id, p_principal_id, null, v_level + 1, v_parent_seq, v_merged_summary,
        null, 2, v_merged_tags,
        jsonb_build_object(
          'mergedChildren', jsonb_build_array(v_c1.id, v_c2.id),
          'project_slug', v_project
        ),
        v_project
      )
      returning id into v_parent_id;

      update public.hivra_brain_episodes
         set parent_id = v_parent_id
       where id in (v_c1.id, v_c2.id);
    end loop;

    v_level := v_level + 1;
  end loop;

  return v_leaf;
end;
$$;

revoke all on function public.hivra_brain_append_episode(uuid, uuid, text, text, text[], jsonb, text) from public, anon, authenticated;
grant execute on function public.hivra_brain_append_episode(uuid, uuid, text, text, text[], jsonb, text) to service_role;

drop function if exists public.hivra_brain_get_episode_view(uuid, uuid, integer);

create or replace function public.hivra_brain_get_episode_view(
  p_org_id uuid,
  p_principal_id uuid,
  p_limit integer default 24,
  p_project_slug text default null
)
returns setof public.hivra_brain_episodes
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 24), 100));
  v_project text := public.hivra_brain_normalize_project_slug(p_project_slug);
begin
  return query
  select e.*
    from public.hivra_brain_episodes e
   where e.org_id = p_org_id
     and e.principal_id = p_principal_id
     and e.parent_id is null
     and (v_project is null or e.project_slug = v_project)
   order by e.level desc, e.seq asc
   limit v_limit;
end;
$$;

revoke all on function public.hivra_brain_get_episode_view(uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.hivra_brain_get_episode_view(uuid, uuid, integer, text) to service_role;

-- ---------------------------------------------------------------------------
-- 7. hivra_brain_search_hybrid (project-aware ranking + scope filtering)
-- ---------------------------------------------------------------------------

drop function if exists public.hivra_brain_search_hybrid(uuid, text[], text, real[], integer);

create or replace function public.hivra_brain_search_hybrid(
  p_org_id uuid,
  p_sources text[],
  p_query text,
  p_query_embedding real[] default null,
  p_limit integer default 10,
  p_project_slug text default null,
  p_scope text default 'auto'
)
returns table (
  id uuid,
  source text,
  slug text,
  title text,
  page_type text,
  tags text[],
  body_md text,
  pinned boolean,
  revision integer,
  updated_by_principal_id uuid,
  updated_by_user_id text,
  updated_at timestamptz,
  memory_scope text,
  project_slug text,
  rank double precision
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_q text := btrim(coalesce(p_query, ''));
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 100));
  v_project text := public.hivra_brain_normalize_project_slug(p_project_slug);
  v_scope text := lower(btrim(coalesce(p_scope, 'auto')));
  v_tsq tsquery;
  v_q_lower text := lower(btrim(coalesce(p_query, '')));
  v_has_vec boolean := p_query_embedding is not null and coalesce(array_length(p_query_embedding, 1), 0) > 0;
begin
  if v_scope not in ('auto', 'current', 'all', 'global') then
    v_scope := 'auto';
  end if;

  if (v_q = '' and not v_has_vec)
     or p_sources is null
     or coalesce(array_length(p_sources, 1), 0) = 0 then
    return;
  end if;

  v_tsq := case when v_q <> '' then websearch_to_tsquery('english', v_q) else ''::tsquery end;

  return query
  with scoped as (
    select p.*
      from public.hivra_brain_pages p
     where p.org_id = p_org_id
       and p.status = 'active'
       and p.memory_scope <> 'ephemeral'
       and (p.expires_at is null or p.expires_at > now())
       and p.source = any(p_sources)
       and (
         v_scope in ('auto', 'all')
         or (v_scope = 'global' and p.memory_scope = 'global')
         or (v_scope = 'current' and (v_project is null or p.project_slug = v_project))
       )
  ),
  kw_ranked as (
    select
      s.id,
      row_number() over (order by ts_rank_cd(s.search_tsv, v_tsq) desc, s.updated_at desc) as kw_pos
      from scoped s
     where v_tsq <> ''::tsquery
       and s.search_tsv @@ v_tsq
  ),
  vec_scores as (
    select
      s.id,
      s.updated_at,
      public.hivra_brain_cosine_similarity(e.embedding, p_query_embedding) as sim
      from scoped s
      join public.hivra_brain_page_embeddings e
        on e.page_id = s.id and e.org_id = p_org_id
     where v_has_vec
  ),
  vec_ranked as (
    select
      vs.id,
      row_number() over (order by vs.sim desc, vs.updated_at desc) as vec_pos
      from vec_scores vs
     where vs.sim > 0.05
  ),
  scored as (
    select
      s.id,
      s.source,
      s.slug,
      s.title,
      s.page_type,
      s.tags,
      s.body_md,
      s.pinned,
      s.revision,
      s.updated_by_principal_id,
      s.updated_by_user_id,
      s.updated_at,
      s.memory_scope,
      s.project_slug,
      (
        (
          coalesce(1.0 / (60.0 + kw.kw_pos), 0.0)
          + coalesce(1.0 / (60.0 + vr.vec_pos), 0.0)
          + case
              when kw.kw_pos is null and vr.vec_pos is null and v_q_lower <> '' then
                case
                  when strpos(lower(s.title), v_q_lower) > 0 then 0.005
                  when strpos(lower(s.slug), v_q_lower) > 0 then 0.004
                  when strpos(lower(s.body_md), v_q_lower) > 0 then 0.001
                  when exists (select 1 from unnest(s.tags) t where strpos(lower(t), v_q_lower) > 0) then 0.002
                  else 0.0
                end
              else 0.0
            end
          + case when s.pinned then 0.002 else 0.0 end
        )
        * case
            when v_scope = 'auto' and v_project is not null and s.project_slug = v_project then 1.15
            when v_scope = 'auto' and s.memory_scope = 'global' then 1.05
            else 1.0
          end
      )::double precision as rrf_rank
      from scoped s
      left join kw_ranked kw on kw.id = s.id
      left join vec_ranked vr on vr.id = s.id
     where kw.kw_pos is not null
        or vr.vec_pos is not null
        or (
          v_q_lower <> '' and (
            strpos(lower(s.title), v_q_lower) > 0
            or strpos(lower(s.slug), v_q_lower) > 0
            or strpos(lower(s.body_md), v_q_lower) > 0
            or exists (select 1 from unnest(s.tags) t where strpos(lower(t), v_q_lower) > 0)
          )
        )
  )
  select
    sc.id,
    sc.source,
    sc.slug,
    sc.title,
    sc.page_type,
    sc.tags,
    sc.body_md,
    sc.pinned,
    sc.revision,
    sc.updated_by_principal_id,
    sc.updated_by_user_id,
    sc.updated_at,
    sc.memory_scope,
    sc.project_slug,
    sc.rrf_rank as rank
    from scored sc
   order by sc.rrf_rank desc, sc.updated_at desc
   limit v_limit;
end;
$$;

revoke all on function public.hivra_brain_search_hybrid(uuid, text[], text, real[], integer, text, text) from public, anon, authenticated;
grant execute on function public.hivra_brain_search_hybrid(uuid, text[], text, real[], integer, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- 8. hivra_mesh_conversations_stats (total_count + per-project facets)
-- ---------------------------------------------------------------------------

create or replace function public.hivra_mesh_conversations_stats(
  p_org_id uuid,
  p_principal_id uuid,
  p_org_wide boolean default false,
  p_query text default null,
  p_runtime text default null,
  p_project text default null,
  p_peer_id text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_q text := nullif(btrim(coalesce(p_query, '')), '');
  v_q_lower text := lower(coalesce(v_q, ''));
  v_runtime text := nullif(lower(btrim(coalesce(p_runtime, ''))), '');
  v_project text := nullif(lower(btrim(coalesce(p_project, ''))), '');
  v_peer text := nullif(btrim(coalesce(p_peer_id, '')), '');
  v_tsq tsquery;
  v_total integer := 0;
  v_projects jsonb := '[]'::jsonb;
begin
  if v_q is not null then
    v_tsq := plainto_tsquery('english', v_q);
  end if;

  with matched as (
    select c.conversation_id, coalesce(nullif(btrim(c.project_label), ''), 'general') as proj
      from public.hivra_mesh_conversations c
     where c.org_id = p_org_id
       and (p_org_wide = true or c.source_principal_id = p_principal_id)
       and (v_runtime is null or lower(c.agent_runtime) = v_runtime)
       and (v_project is null or strpos(lower(coalesce(c.project_label, '')), v_project) > 0)
       and (v_peer is null or c.source_peer_id = v_peer)
       and (
         v_q is null
         or (
           v_tsq is not null
           and v_tsq <> ''::tsquery
           and to_tsvector('english', coalesce(c.title, '') || ' ' || coalesce(c.summary, '') || ' ' || coalesce(c.project_label, '')) @@ v_tsq
         )
         or strpos(lower(c.title), v_q_lower) > 0
         or strpos(lower(coalesce(c.summary, '')), v_q_lower) > 0
         or strpos(lower(coalesce(c.project_label, '')), v_q_lower) > 0
         or exists (
           select 1
             from public.hivra_mesh_conversation_turns t
            where t.org_id = c.org_id
              and t.conversation_id = c.conversation_id
              and v_tsq is not null
              and v_tsq <> ''::tsquery
              and to_tsvector('english', t.body_md) @@ v_tsq
         )
       )
  ),
  proj_counts as (
    select proj, count(*)::integer as cnt
      from matched
     group by proj
     order by cnt desc, proj asc
     limit 25
  )
  select
    (select count(*)::integer from matched),
    coalesce((select jsonb_agg(jsonb_build_object('project_label', proj, 'count', cnt)) from proj_counts), '[]'::jsonb)
    into v_total, v_projects;

  return jsonb_build_object(
    'total_count', coalesce(v_total, 0),
    'projects', coalesce(v_projects, '[]'::jsonb)
  );
end;
$$;

revoke all on function public.hivra_mesh_conversations_stats(uuid, uuid, boolean, text, text, text, text) from public, anon, authenticated;
grant execute on function public.hivra_mesh_conversations_stats(uuid, uuid, boolean, text, text, text, text) to service_role;

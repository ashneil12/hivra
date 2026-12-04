-- Shared Memory System, Wave 4: Episodic zoom trees, pure-SQL hybrid RRF
-- vector+FTS search, and dream-curator review proposals with one-click undo.
--
-- Builds on Package B1 (20261008100000_agent_network_identity_policy.sql),
-- Tier A (20261201100000_shared_memory_tier_a.sql), and Workflows
-- (20261201110000_shared_memory_workflows_and_apps.sql).
--
-- Access: service role only. Row level security is enabled with no policy,
-- every API role is revoked, and service_role may SELECT the tables but write
-- them only through SECURITY DEFINER functions.
--
-- Class: additive, 100% idempotent on re-run.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Tables: episodic zoom tree, page embeddings, review proposals
-- ---------------------------------------------------------------------------

create table if not exists public.hivra_brain_episodes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  principal_id uuid not null,
  parent_id uuid references public.hivra_brain_episodes (id) on delete set null,
  level integer not null default 0 check (level >= 0 and level <= 24),
  seq bigint not null,
  summary_line text not null,
  raw_content text,
  child_count integer not null default 0,
  tags text[] not null default '{}',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default clock_timestamp()
);

comment on table public.hivra_brain_episodes is
  'Hierarchical binary-tree episodic memory per (org, principal) supporting zoomable summaries. Service role only.';

create index if not exists hivra_brain_episodes_org_principal_level_seq_idx
  on public.hivra_brain_episodes (org_id, principal_id, level, seq desc);

create index if not exists hivra_brain_episodes_parent_idx
  on public.hivra_brain_episodes (parent_id);

create table if not exists public.hivra_brain_page_embeddings (
  page_id uuid primary key references public.hivra_brain_pages (id) on delete cascade,
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  model text not null,
  dims integer not null check (dims > 0 and dims <= 4096),
  embedding real[] not null,
  updated_at timestamptz not null default clock_timestamp()
);

comment on table public.hivra_brain_page_embeddings is
  'Dense vector embeddings for shared memory pages used by pure-SQL hybrid RRF search. Service role only.';

create index if not exists hivra_brain_page_embeddings_org_idx
  on public.hivra_brain_page_embeddings (org_id);

create table if not exists public.hivra_brain_review_proposals (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  kind text not null check (
    kind in ('merge_duplicate', 'resolve_contradiction', 'archive_stale', 'lesson_from_mistake', 'promote_shared')
  ),
  status text not null default 'pending' check (
    status in ('pending', 'approved', 'rejected', 'undone')
  ),
  title text not null,
  rationale text not null,
  target_page_ids uuid[] not null default '{}',
  proposed_payload jsonb not null default '{}'::jsonb,
  undo_snapshot jsonb,
  evidence_episode_ids uuid[] not null default '{}',
  eval_passed boolean not null default false,
  source_principal_id uuid,
  resolved_by_user_id text,
  resolved_at timestamptz,
  created_at timestamptz not null default clock_timestamp()
);

comment on table public.hivra_brain_review_proposals is
  'Dream-curator and agent-proposed shared memory changes awaiting human review, with reversible undo snapshots. Service role only.';

create index if not exists hivra_brain_review_proposals_org_status_created_idx
  on public.hivra_brain_review_proposals (org_id, status, created_at desc);

-- ---------------------------------------------------------------------------
-- Episodic zoom tree RPCs
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_append_episode(
  p_org_id uuid,
  p_principal_id uuid,
  p_raw_content text,
  p_summary_line text default null,
  p_tags text[] default '{}',
  p_metadata jsonb default '{}'::jsonb
)
returns public.hivra_brain_episodes
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_raw text := nullif(btrim(coalesce(p_raw_content, '')), '');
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
    raw_content, child_count, tags, metadata
  ) values (
    p_org_id, p_principal_id, null, 0, v_seq, v_summary,
    p_raw_content, 0, coalesce(p_tags, '{}'), coalesce(p_metadata, '{}'::jsonb)
  )
  returning * into v_leaf;

  -- Deterministic incremental binary-tree merge:
  -- Level 0 keeps the 2 most recent raw leaves unparented (merges oldest 2 when >= 4).
  -- Levels 1..23 merge the oldest 2 unparented nodes whenever >= 2 exist.
  while v_level < 24 loop
    v_threshold := case when v_level = 0 then 4 else 2 end;

    loop
      select count(*)::integer into v_unparented_count
        from public.hivra_brain_episodes
       where org_id = p_org_id
         and principal_id = p_principal_id
         and level = v_level
         and parent_id is null;

      exit when v_unparented_count < v_threshold;

      select * into v_c1
        from public.hivra_brain_episodes
       where org_id = p_org_id
         and principal_id = p_principal_id
         and level = v_level
         and parent_id is null
       order by seq asc
       limit 1;

      select * into v_c2
        from public.hivra_brain_episodes
       where org_id = p_org_id
         and principal_id = p_principal_id
         and level = v_level
         and parent_id is null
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
        raw_content, child_count, tags, metadata
      ) values (
        p_org_id, p_principal_id, null, v_level + 1, v_parent_seq, v_merged_summary,
        null, 2, v_merged_tags,
        jsonb_build_object('mergedChildren', jsonb_build_array(v_c1.id, v_c2.id))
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

create or replace function public.hivra_brain_get_episode_view(
  p_org_id uuid,
  p_principal_id uuid,
  p_limit integer default 24
)
returns setof public.hivra_brain_episodes
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 24), 100));
begin
  return query
  select e.*
    from public.hivra_brain_episodes e
   where e.org_id = p_org_id
     and e.principal_id = p_principal_id
     and e.parent_id is null
   order by e.level desc, e.seq asc
   limit v_limit;
end;
$$;

create or replace function public.hivra_brain_zoom_episode(
  p_org_id uuid,
  p_node_id uuid
)
returns table (node jsonb, children jsonb)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_node public.hivra_brain_episodes;
  v_children jsonb;
begin
  select * into v_node
    from public.hivra_brain_episodes
   where org_id = p_org_id
     and id = p_node_id;

  if not found then
    raise exception 'hivra_brain: episode node not found' using errcode = 'HN404';
  end if;

  select coalesce(jsonb_agg(to_jsonb(c) order by c.seq asc), '[]'::jsonb)
    into v_children
    from public.hivra_brain_episodes c
   where c.org_id = p_org_id
     and c.parent_id = p_node_id;

  return query select to_jsonb(v_node), v_children;
end;
$$;

-- ---------------------------------------------------------------------------
-- Pure-SQL hybrid RRF vector + FTS search RPCs
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_cosine_similarity(
  a real[],
  b real[]
)
returns double precision
language plpgsql
immutable
parallel safe
set search_path = public, pg_temp
as $$
declare
  v_len integer;
  v_i integer;
  v_dot double precision := 0.0;
  v_norm_a double precision := 0.0;
  v_norm_b double precision := 0.0;
  v_av double precision;
  v_bv double precision;
begin
  if a is null or b is null then
    return 0.0;
  end if;
  v_len := coalesce(array_length(a, 1), 0);
  if v_len = 0 or v_len <> coalesce(array_length(b, 1), 0) then
    return 0.0;
  end if;

  for v_i in 1..v_len loop
    v_av := coalesce(a[v_i], 0.0)::double precision;
    v_bv := coalesce(b[v_i], 0.0)::double precision;
    v_dot := v_dot + (v_av * v_bv);
    v_norm_a := v_norm_a + (v_av * v_av);
    v_norm_b := v_norm_b + (v_bv * v_bv);
  end loop;

  if v_norm_a <= 0.0 or v_norm_b <= 0.0 then
    return 0.0;
  end if;

  return v_dot / (sqrt(v_norm_a) * sqrt(v_norm_b));
end;
$$;

create or replace function public.hivra_brain_upsert_page_embedding(
  p_org_id uuid,
  p_page_id uuid,
  p_model text,
  p_embedding real[]
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_model text := nullif(btrim(coalesce(p_model, '')), '');
  v_dims integer := coalesce(array_length(p_embedding, 1), 0);
begin
  if not exists (
    select 1 from public.hivra_brain_pages
     where org_id = p_org_id and id = p_page_id
  ) then
    raise exception 'hivra_brain: page not found in organization' using errcode = 'HN404';
  end if;

  if v_model is null then
    raise exception 'hivra_brain: embedding model is required' using errcode = 'HN422';
  end if;

  if v_dims <= 0 or v_dims > 4096 then
    raise exception 'hivra_brain: embedding dimensions must be between 1 and 4096' using errcode = 'HN422';
  end if;

  insert into public.hivra_brain_page_embeddings (
    page_id, org_id, model, dims, embedding, updated_at
  ) values (
    p_page_id, p_org_id, v_model, v_dims, p_embedding, clock_timestamp()
  )
  on conflict (page_id) do update set
    model = excluded.model,
    dims = excluded.dims,
    embedding = excluded.embedding,
    updated_at = clock_timestamp();
end;
$$;

create or replace function public.hivra_brain_search_hybrid(
  p_org_id uuid,
  p_sources text[],
  p_query text,
  p_query_embedding real[] default null,
  p_limit integer default 10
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
  rank double precision
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_q text := btrim(coalesce(p_query, ''));
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 100));
  v_tsq tsquery;
  v_like text;
  v_has_vec boolean := p_query_embedding is not null and coalesce(array_length(p_query_embedding, 1), 0) > 0;
begin
  if (v_q = '' and not v_has_vec)
     or p_sources is null
     or coalesce(array_length(p_sources, 1), 0) = 0 then
    return;
  end if;

  v_tsq := case when v_q <> '' then websearch_to_tsquery('english', v_q) else ''::tsquery end;
  v_like := case
    when v_q <> '' then '%' || replace(replace(replace(v_q, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%'
    else null
  end;

  return query
  with scoped as (
    select p.*
      from public.hivra_brain_pages p
     where p.org_id = p_org_id
       and p.status = 'active'
       and p.source = any(p_sources)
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
      (
        coalesce(1.0 / (60.0 + kw.kw_pos), 0.0)
        + coalesce(1.0 / (60.0 + vr.vec_pos), 0.0)
        + case
            when kw.kw_pos is null and vr.vec_pos is null and v_like is not null then
              case
                when s.title ilike v_like escape E'\\' then 0.005
                when s.slug ilike v_like escape E'\\' then 0.004
                when s.body_md ilike v_like escape E'\\' then 0.001
                when exists (select 1 from unnest(s.tags) t where t ilike v_like escape E'\\') then 0.002
                else 0.0
              end
            else 0.0
          end
        + case when s.pinned then 0.002 else 0.0 end
      )::double precision as rrf_rank
      from scoped s
      left join kw_ranked kw on kw.id = s.id
      left join vec_ranked vr on vr.id = s.id
     where kw.kw_pos is not null
        or vr.vec_pos is not null
        or (
          v_like is not null and (
            s.title ilike v_like escape E'\\'
            or s.slug ilike v_like escape E'\\'
            or s.body_md ilike v_like escape E'\\'
            or exists (select 1 from unnest(s.tags) t where t ilike v_like escape E'\\')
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
    sc.rrf_rank as rank
    from scored sc
   order by sc.rrf_rank desc, sc.updated_at desc
   limit v_limit;
end;
$$;

-- ---------------------------------------------------------------------------
-- Dream-curator review proposal RPCs
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_create_proposal(
  p_org_id uuid,
  p_kind text,
  p_title text,
  p_rationale text,
  p_target_page_ids uuid[] default '{}',
  p_proposed_payload jsonb default '{}'::jsonb,
  p_evidence_episode_ids uuid[] default '{}',
  p_eval_passed boolean default false,
  p_source_principal_id uuid default null
)
returns public.hivra_brain_review_proposals
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_title text := nullif(btrim(coalesce(p_title, '')), '');
  v_rationale text := nullif(btrim(coalesce(p_rationale, '')), '');
  v_row public.hivra_brain_review_proposals;
begin
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;
  if p_kind is null or p_kind not in (
    'merge_duplicate', 'resolve_contradiction', 'archive_stale', 'lesson_from_mistake', 'promote_shared'
  ) then
    raise exception 'hivra_brain: invalid proposal kind' using errcode = 'HN422';
  end if;
  if v_title is null then
    raise exception 'hivra_brain: proposal title is required' using errcode = 'HN422';
  end if;
  if v_rationale is null then
    raise exception 'hivra_brain: proposal rationale is required' using errcode = 'HN422';
  end if;

  insert into public.hivra_brain_review_proposals (
    org_id, kind, status, title, rationale, target_page_ids,
    proposed_payload, evidence_episode_ids, eval_passed, source_principal_id
  ) values (
    p_org_id,
    p_kind,
    'pending',
    left(v_title, 240),
    left(v_rationale, 2000),
    coalesce(p_target_page_ids, '{}'),
    coalesce(p_proposed_payload, '{}'::jsonb),
    coalesce(p_evidence_episode_ids, '{}'),
    coalesce(p_eval_passed, false),
    p_source_principal_id
  )
  returning * into v_row;

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.proposal.create',
    null,
    p_source_principal_id,
    null,
    left('proposal:' || p_kind, 256),
    'allow',
    'brain:proposal_create',
    null,
    null,
    null,
    null,
    jsonb_build_object('proposalId', v_row.id, 'kind', p_kind, 'evalPassed', v_row.eval_passed)
  );

  return v_row;
end;
$$;

create or replace function public.hivra_brain_list_proposals(
  p_org_id uuid,
  p_status text default null,
  p_limit integer default 50
)
returns setof public.hivra_brain_review_proposals
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 200));
  v_status text := nullif(btrim(coalesce(p_status, '')), '');
begin
  return query
  select r.*
    from public.hivra_brain_review_proposals r
   where r.org_id = p_org_id
     and (v_status is null or r.status = v_status)
   order by r.created_at desc
   limit v_limit;
end;
$$;

create or replace function public.hivra_brain_resolve_proposal(
  p_org_id uuid,
  p_proposal_id uuid,
  p_decision text,
  p_actor_user_id text
)
returns public.hivra_brain_review_proposals
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_prop public.hivra_brain_review_proposals;
  v_updated public.hivra_brain_review_proposals;
  v_payload jsonb;
  v_source text;
  v_slug text;
  v_title text;
  v_body_md text;
  v_page_type text;
  v_tags text[];
  v_existing public.hivra_brain_pages;
  v_page public.hivra_brain_pages;
  v_sec public.hivra_brain_pages;
  v_created_new boolean;
  v_prev_rev integer;
  v_undo jsonb := '{}'::jsonb;
  v_archived_arr jsonb := '[]'::jsonb;
  v_sec_snapshot jsonb := null;
  v_target_id uuid;
  v_archive_slug text;
  v_item jsonb;
  v_action text;
  v_primary_snap jsonb;
begin
  if p_decision is null or p_decision not in ('approve', 'reject', 'undo') then
    raise exception 'hivra_brain: decision must be approve, reject, or undo' using errcode = 'HN422';
  end if;
  if p_actor_user_id is null or length(btrim(p_actor_user_id)) = 0 then
    raise exception 'hivra_brain: actor_user_id is required' using errcode = 'HN422';
  end if;

  select * into v_prop
    from public.hivra_brain_review_proposals
   where org_id = p_org_id
     and id = p_proposal_id
   for update;

  if not found then
    raise exception 'hivra_brain: proposal not found' using errcode = 'HN404';
  end if;

  v_payload := coalesce(v_prop.proposed_payload, '{}'::jsonb);

  if p_decision = 'approve' then
    if v_prop.status <> 'pending' then
      raise exception 'hivra_brain: only pending proposals can be approved' using errcode = 'HN409';
    end if;

    if v_prop.kind in ('lesson_from_mistake', 'promote_shared') then
      v_source := coalesce(nullif(btrim(v_payload ->> 'source'), ''), 'org');
      v_slug := nullif(btrim(v_payload ->> 'slug'), '');
      v_title := coalesce(nullif(btrim(v_payload ->> 'title'), ''), v_prop.title);
      v_body_md := coalesce(v_payload ->> 'bodyMd', '');
      v_page_type := coalesce(nullif(btrim(v_payload ->> 'pageType'), ''), 'lesson');
      select coalesce(array_agg(elem::text), '{}') into v_tags
        from jsonb_array_elements_text(coalesce(v_payload -> 'tags', '[]'::jsonb)) elem;

      if v_slug is null then
        raise exception 'hivra_brain: proposal payload missing slug' using errcode = 'HN422';
      end if;

      select * into v_existing
        from public.hivra_brain_pages
       where org_id = p_org_id
         and source = lower(v_source)
         and slug = lower(v_slug);

      if found then
        v_created_new := false;
        v_prev_rev := v_existing.revision;
      else
        v_created_new := true;
        v_prev_rev := null;
      end if;

      v_page := public.hivra_brain_put_page(
        p_org_id, v_source, v_slug, v_title, v_body_md, v_page_type, v_tags,
        false, 'replace', 'approved proposal ' || p_proposal_id::text,
        null, p_actor_user_id, null, null, null
      );

      v_undo := jsonb_build_object(
        'action', 'put',
        'pageId', v_page.id,
        'source', v_page.source,
        'slug', v_page.slug,
        'createdNew', v_created_new,
        'previousRevision', v_prev_rev
      );

    elsif v_prop.kind = 'archive_stale' then
      foreach v_target_id in array coalesce(v_prop.target_page_ids, '{}') loop
        select * into v_existing
          from public.hivra_brain_pages
         where org_id = p_org_id and id = v_target_id;

        if found and v_existing.status = 'active' then
          v_archived_arr := v_archived_arr || jsonb_build_array(
            jsonb_build_object(
              'pageId', v_existing.id,
              'source', v_existing.source,
              'slug', v_existing.slug,
              'previousRevision', v_existing.revision
            )
          );
          perform public.hivra_brain_forget_page(
            p_org_id, v_existing.source, v_existing.slug,
            'approved archive_stale proposal ' || p_proposal_id::text,
            null, p_actor_user_id
          );
        end if;
      end loop;

      v_undo := jsonb_build_object(
        'action', 'archive',
        'archived', v_archived_arr
      );

    elsif v_prop.kind in ('merge_duplicate', 'resolve_contradiction') then
      v_source := coalesce(nullif(btrim(v_payload ->> 'source'), ''), 'org');
      v_slug := nullif(btrim(v_payload ->> 'primarySlug'), '');
      v_title := coalesce(nullif(btrim(v_payload ->> 'title'), ''), v_prop.title);
      v_body_md := coalesce(v_payload ->> 'mergedBodyMd', '');
      v_archive_slug := nullif(btrim(v_payload ->> 'archiveSlug'), '');

      if v_slug is null then
        raise exception 'hivra_brain: proposal payload missing primarySlug' using errcode = 'HN422';
      end if;

      select * into v_existing
        from public.hivra_brain_pages
       where org_id = p_org_id
         and source = lower(v_source)
         and slug = lower(v_slug);

      if found then
        v_created_new := false;
        v_prev_rev := v_existing.revision;
      else
        v_created_new := true;
        v_prev_rev := null;
      end if;

      v_page := public.hivra_brain_put_page(
        p_org_id, v_source, v_slug, v_title, v_body_md,
        coalesce(v_existing.page_type, 'note'),
        coalesce(v_existing.tags, '{}'),
        coalesce(v_existing.pinned, false),
        'replace', 'approved ' || v_prop.kind || ' proposal ' || p_proposal_id::text,
        null, p_actor_user_id, null, null, null
      );

      if v_archive_slug is not null then
        select * into v_sec
          from public.hivra_brain_pages
         where org_id = p_org_id
           and source = lower(v_source)
           and slug = lower(v_archive_slug);

        if found and v_sec.status = 'active' then
          v_sec_snapshot := jsonb_build_object(
            'pageId', v_sec.id,
            'source', v_sec.source,
            'slug', v_sec.slug,
            'previousRevision', v_sec.revision
          );
          perform public.hivra_brain_forget_page(
            p_org_id, v_sec.source, v_sec.slug,
            'archived secondary page in proposal ' || p_proposal_id::text,
            null, p_actor_user_id
          );
        end if;
      end if;

      v_undo := jsonb_build_object(
        'action', 'merge',
        'primary', jsonb_build_object(
          'pageId', v_page.id,
          'source', v_page.source,
          'slug', v_page.slug,
          'createdNew', v_created_new,
          'previousRevision', v_prev_rev
        ),
        'archived', v_sec_snapshot
      );
    end if;

    update public.hivra_brain_review_proposals
       set status = 'approved',
           undo_snapshot = v_undo,
           resolved_by_user_id = p_actor_user_id,
           resolved_at = clock_timestamp()
     where id = p_proposal_id
    returning * into v_updated;

  elsif p_decision = 'reject' then
    if v_prop.status <> 'pending' then
      raise exception 'hivra_brain: only pending proposals can be rejected' using errcode = 'HN409';
    end if;

    update public.hivra_brain_review_proposals
       set status = 'rejected',
           resolved_by_user_id = p_actor_user_id,
           resolved_at = clock_timestamp()
     where id = p_proposal_id
    returning * into v_updated;

  elsif p_decision = 'undo' then
    if v_prop.status <> 'approved' then
      raise exception 'hivra_brain: only approved proposals can be undone' using errcode = 'HN409';
    end if;

    v_action := v_prop.undo_snapshot ->> 'action';

    if v_action = 'put' then
      if coalesce((v_prop.undo_snapshot ->> 'createdNew')::boolean, false) then
        perform public.hivra_brain_forget_page(
          p_org_id,
          v_prop.undo_snapshot ->> 'source',
          v_prop.undo_snapshot ->> 'slug',
          'undone proposal ' || p_proposal_id::text,
          null, p_actor_user_id
        );
      else
        perform public.hivra_brain_restore_revision(
          p_org_id,
          (v_prop.undo_snapshot ->> 'pageId')::uuid,
          (v_prop.undo_snapshot ->> 'previousRevision')::integer,
          p_actor_user_id
        );
      end if;

    elsif v_action = 'archive' then
      for v_item in
        select elem from jsonb_array_elements(coalesce(v_prop.undo_snapshot -> 'archived', '[]'::jsonb)) elem
      loop
        perform public.hivra_brain_restore_revision(
          p_org_id,
          (v_item ->> 'pageId')::uuid,
          (v_item ->> 'previousRevision')::integer,
          p_actor_user_id
        );
      end loop;

    elsif v_action = 'merge' then
      v_primary_snap := v_prop.undo_snapshot -> 'primary';
      if v_primary_snap is not null and jsonb_typeof(v_primary_snap) = 'object' then
        if coalesce((v_primary_snap ->> 'createdNew')::boolean, false) then
          perform public.hivra_brain_forget_page(
            p_org_id,
            v_primary_snap ->> 'source',
            v_primary_snap ->> 'slug',
            'undone merge proposal ' || p_proposal_id::text,
            null, p_actor_user_id
          );
        else
          perform public.hivra_brain_restore_revision(
            p_org_id,
            (v_primary_snap ->> 'pageId')::uuid,
            (v_primary_snap ->> 'previousRevision')::integer,
            p_actor_user_id
          );
        end if;
      end if;

      v_sec_snapshot := v_prop.undo_snapshot -> 'archived';
      if v_sec_snapshot is not null and jsonb_typeof(v_sec_snapshot) = 'object' and (v_sec_snapshot ->> 'pageId') is not null then
        perform public.hivra_brain_restore_revision(
          p_org_id,
          (v_sec_snapshot ->> 'pageId')::uuid,
          (v_sec_snapshot ->> 'previousRevision')::integer,
          p_actor_user_id
        );
      end if;
    end if;

    update public.hivra_brain_review_proposals
       set status = 'undone',
           resolved_by_user_id = p_actor_user_id,
           resolved_at = clock_timestamp()
     where id = p_proposal_id
    returning * into v_updated;
  end if;

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.proposal.' || p_decision,
    p_actor_user_id,
    null,
    null,
    left('proposal:' || v_prop.kind, 256),
    'allow',
    'brain:proposal_' || p_decision,
    null,
    null,
    null,
    null,
    jsonb_build_object('proposalId', p_proposal_id, 'status', v_updated.status)
  );

  return v_updated;
end;
$$;

-- ---------------------------------------------------------------------------
-- Update hivra_brain_erase_all_pages to also wipe episodes, embeddings, proposals
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_erase_all_pages(
  p_org_id uuid,
  p_actor_user_id text
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_deleted integer := 0;
begin
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;

  perform set_config('hivra.brain_erase_org', p_org_id::text, true);
  delete from public.hivra_brain_page_embeddings where org_id = p_org_id;
  delete from public.hivra_brain_episodes where org_id = p_org_id;
  delete from public.hivra_brain_review_proposals where org_id = p_org_id;
  delete from public.hivra_brain_pages where org_id = p_org_id;
  get diagnostics v_deleted = row_count;
  perform set_config('hivra.brain_erase_org', '', true);

  update public.hivra_org_brain_config
     set backend = 'hivra_pg',
         migration_state = 'idle',
         gbrain_endpoint = null,
         gbrain_instance_id = null,
         gbrain_pool_profile = '{}'::jsonb,
         updated_at = clock_timestamp()
   where org_id = p_org_id;

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.erase_all',
    p_actor_user_id,
    null,
    null,
    'brain:all',
    'n/a',
    'brain:erase_all',
    null,
    null,
    null,
    null,
    jsonb_build_object('pagesDeleted', v_deleted)
  );

  return v_deleted;
end;
$$;

-- ---------------------------------------------------------------------------
-- Access: service role only (matches B1 & Tier A posture)
-- ---------------------------------------------------------------------------

alter table public.hivra_brain_episodes enable row level security;
alter table public.hivra_brain_page_embeddings enable row level security;
alter table public.hivra_brain_review_proposals enable row level security;

revoke all on table
  public.hivra_brain_episodes,
  public.hivra_brain_page_embeddings,
  public.hivra_brain_review_proposals
  from public, anon, authenticated;

revoke insert, update, delete, truncate on table
  public.hivra_brain_episodes,
  public.hivra_brain_page_embeddings,
  public.hivra_brain_review_proposals
  from service_role;

grant select on table
  public.hivra_brain_episodes,
  public.hivra_brain_page_embeddings,
  public.hivra_brain_review_proposals
  to service_role;

revoke all on function
  public.hivra_brain_append_episode(uuid, uuid, text, text, text[], jsonb),
  public.hivra_brain_get_episode_view(uuid, uuid, integer),
  public.hivra_brain_zoom_episode(uuid, uuid),
  public.hivra_brain_cosine_similarity(real[], real[]),
  public.hivra_brain_upsert_page_embedding(uuid, uuid, text, real[]),
  public.hivra_brain_search_hybrid(uuid, text[], text, real[], integer),
  public.hivra_brain_create_proposal(uuid, text, text, text, uuid[], jsonb, uuid[], boolean, uuid),
  public.hivra_brain_list_proposals(uuid, text, integer),
  public.hivra_brain_resolve_proposal(uuid, uuid, text, text),
  public.hivra_brain_erase_all_pages(uuid, text)
  from public, anon, authenticated;

grant execute on function
  public.hivra_brain_append_episode(uuid, uuid, text, text, text[], jsonb),
  public.hivra_brain_get_episode_view(uuid, uuid, integer),
  public.hivra_brain_zoom_episode(uuid, uuid),
  public.hivra_brain_cosine_similarity(real[], real[]),
  public.hivra_brain_upsert_page_embedding(uuid, uuid, text, real[]),
  public.hivra_brain_search_hybrid(uuid, text[], text, real[], integer),
  public.hivra_brain_create_proposal(uuid, text, text, text, uuid[], jsonb, uuid[], boolean, uuid),
  public.hivra_brain_list_proposals(uuid, text, integer),
  public.hivra_brain_resolve_proposal(uuid, uuid, text, text),
  public.hivra_brain_erase_all_pages(uuid, text)
  to service_role;

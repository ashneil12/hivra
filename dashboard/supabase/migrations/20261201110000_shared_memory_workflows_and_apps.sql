-- Shared Memory System: Multi-agent workflow coordination (optimistic
-- concurrency, structured handoffs with atomic FOR UPDATE claim, 4-section
-- brief) and external MCP client registration.
--
-- Design: docs/superpowers/specs/2026-12-01-shared-memory-system.md (Section 6)
-- Builds on Package B1 (20261008100000_agent_network_identity_policy.sql)
-- and Tier A (20261201100000_shared_memory_tier_a.sql).
--
-- Access: service role only. Row level security is enabled with no policy,
-- every API role is revoked, and service_role may SELECT the tables but write
-- them only through SECURITY DEFINER functions.
--
-- Class: additive, 100% idempotent on re-run.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Columns & indexes on existing Tier A tables
-- ---------------------------------------------------------------------------

alter table public.hivra_brain_pages
  add column if not exists metadata jsonb not null default '{}'::jsonb;

alter table public.hivra_brain_pages
  add column if not exists actor_label text;

alter table public.hivra_brain_page_revisions
  add column if not exists metadata jsonb not null default '{}'::jsonb;

alter table public.hivra_brain_page_revisions
  add column if not exists actor_label text;

create index if not exists hivra_brain_pages_org_handoffs_idx
  on public.hivra_brain_pages (org_id, updated_at desc)
  where status = 'active' and page_type = 'handoff';

create index if not exists hivra_brain_pages_org_apps_idx
  on public.hivra_brain_pages (org_id, updated_at desc)
  where status = 'active' and (page_type = 'app_context' or slug like 'apps/%');

-- ---------------------------------------------------------------------------
-- External MCP clients table
-- ---------------------------------------------------------------------------

create table if not exists public.hivra_brain_external_clients (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  principal_id uuid not null,
  user_id text not null,
  label text not null check (char_length(btrim(label)) between 1 and 120),
  client_kind text not null check (
    client_kind in ('claude_desktop', 'cursor', 'windsurf', 'local_cli', 'custom_app')
  ),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (org_id, principal_id)
    references public.hivra_principals (org_id, id) on delete cascade
);

comment on table public.hivra_brain_external_clients is
  'Named external MCP clients registered as first-class principals in an organization shared brain. Service role only.';

create index if not exists hivra_brain_external_clients_org_user_idx
  on public.hivra_brain_external_clients (org_id, user_id, created_at desc);

alter table public.hivra_brain_external_clients enable row level security;

revoke all on public.hivra_brain_external_clients
  from public, anon, authenticated, service_role;

grant select on public.hivra_brain_external_clients
  to service_role;

-- ---------------------------------------------------------------------------
-- Updated put_page with optimistic concurrency, metadata, and actor_label
-- ---------------------------------------------------------------------------

-- Drop the previous 12-argument overload so callers never hit an ambiguous overload.
drop function if exists public.hivra_brain_put_page(
  uuid, text, text, text, text, text, text[], boolean, text, text, uuid, text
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
  p_actor_label text default null
)
returns public.hivra_brain_pages
language plpgsql
security definer
set search_path = pg_catalog, public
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
      updated_by_principal_id, updated_by_user_id, metadata, actor_label
    ) values (
      p_org_id, v_source, v_slug, v_title, v_page_type, v_tags, p_body_md,
      v_pinned, 'active', 1, p_actor_principal_id, p_actor_user_id,
      p_actor_principal_id, p_actor_user_id, v_metadata, v_actor_label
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
      'pinned', v_page.pinned
    )
  );

  return v_page;
end;
$$;

-- ---------------------------------------------------------------------------
-- Atomic compare-and-swap handoff claim
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_claim_handoff(
  p_org_id uuid,
  p_source text,
  p_slug text,
  p_expected_revision integer,
  p_status text,
  p_note text default null,
  p_actor_principal_id uuid default null,
  p_actor_user_id text default null,
  p_actor_label text default null
)
returns public.hivra_brain_pages
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_source text := lower(btrim(coalesce(p_source, '')));
  v_slug text := lower(btrim(coalesce(p_slug, '')));
  v_actor_label text := nullif(btrim(coalesce(p_actor_label, '')), '');
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_existing public.hivra_brain_pages;
  v_page public.hivra_brain_pages;
  v_now timestamptz := clock_timestamp();
  v_metadata jsonb;
  v_body text;
  v_digest text;
  v_size integer;
begin
  if p_status is null or p_status not in ('open', 'in_progress', 'blocked', 'done') then
    raise exception 'hivra_brain: status must be open, in_progress, blocked, or done' using errcode = 'HN422';
  end if;
  if p_expected_revision is null then
    raise exception 'hivra_brain: expected_revision is required' using errcode = 'HN422';
  end if;

  select * into v_existing
    from public.hivra_brain_pages
   where org_id = p_org_id
     and source = v_source
     and slug = v_slug
     and status = 'active'
   for update;

  if not found then
    raise exception 'hivra_brain: handoff page not found' using errcode = 'HN404';
  end if;

  if v_existing.revision <> p_expected_revision then
    raise exception 'hivra_net: revision conflict (expected %, current %)', p_expected_revision, v_existing.revision
      using errcode = 'HN409';
  end if;

  v_metadata := coalesce(v_existing.metadata, '{}'::jsonb) || jsonb_build_object(
    'workflowStatus', p_status,
    'claimedByPrincipalId', p_actor_principal_id,
    'claimedByUserId', p_actor_user_id,
    'claimedByLabel', v_actor_label,
    'claimedAt', v_now
  );

  if v_note is not null then
    v_body := v_existing.body_md
      || E'\n\n- [' || to_char(v_now at time zone 'UTC', 'YYYY-MM-DD HH24:MI"Z"')
      || '] (' || coalesce(v_actor_label, p_actor_principal_id::text, p_actor_user_id, 'agent')
      || ', status: ' || p_status || '): ' || v_note;
  else
    v_body := v_existing.body_md;
  end if;

  update public.hivra_brain_pages
     set body_md = v_body,
         metadata = v_metadata,
         actor_label = v_actor_label,
         revision = v_existing.revision + 1,
         updated_by_principal_id = p_actor_principal_id,
         updated_by_user_id = p_actor_user_id,
         updated_at = v_now
   where id = v_existing.id
  returning * into v_page;

  insert into public.hivra_brain_page_revisions (
    org_id, page_id, revision, source, slug, title, page_type, tags,
    body_md, pinned, status, change_reason, actor_principal_id, actor_user_id,
    metadata, actor_label
  ) values (
    v_page.org_id, v_page.id, v_page.revision, v_page.source, v_page.slug,
    v_page.title, v_page.page_type, v_page.tags, v_page.body_md,
    v_page.pinned, v_page.status, 'handoff claim: ' || p_status,
    p_actor_principal_id, p_actor_user_id,
    v_page.metadata, v_page.actor_label
  );

  v_digest := encode(sha256(convert_to(v_page.body_md, 'UTF8')), 'hex');
  v_size := octet_length(v_page.body_md);

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.handoff.claim',
    p_actor_user_id,
    p_actor_principal_id,
    null,
    left(v_page.source || '/' || v_page.slug, 256),
    'allow',
    'brain:handoff_claim',
    left('status:' || p_status, 500),
    null,
    v_digest,
    v_size,
    jsonb_build_object(
      'pageId', v_page.id,
      'revision', v_page.revision,
      'workflowStatus', p_status
    )
  );

  return v_page;
end;
$$;

-- ---------------------------------------------------------------------------
-- Updated 4-section brief: pinned, handoffs, apps, recent
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_brief(
  p_org_id uuid,
  p_sources text[],
  p_recent_limit integer default 15
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_recent_limit, 15), 100));
  v_pinned jsonb;
  v_handoffs jsonb;
  v_apps jsonb;
  v_recent jsonb;
begin
  if p_sources is null or coalesce(array_length(p_sources, 1), 0) = 0 then
    return jsonb_build_object(
      'pinned', '[]'::jsonb,
      'handoffs', '[]'::jsonb,
      'apps', '[]'::jsonb,
      'recent', '[]'::jsonb
    );
  end if;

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
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) as row_obj
      from public.hivra_brain_pages p
      where p.org_id = p_org_id
        and p.status = 'active'
        and p.pinned = true
        and p.source = any(p_sources)
      order by p.updated_at desc
      limit v_limit
    ) pinned_rows;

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
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) as row_obj
      from public.hivra_brain_pages p
      where p.org_id = p_org_id
        and p.status = 'active'
        and p.page_type = 'handoff'
        and coalesce(p.metadata ->> 'workflowStatus', 'open') in ('open', 'in_progress', 'blocked')
        and p.source = any(p_sources)
      order by p.updated_at desc
      limit 10
    ) handoff_rows;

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
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) as row_obj
      from public.hivra_brain_pages p
      where p.org_id = p_org_id
        and p.status = 'active'
        and (p.page_type = 'app_context' or p.slug like 'apps/%')
        and p.source = any(p_sources)
      order by p.updated_at desc
      limit 10
    ) app_rows;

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
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) as row_obj
      from public.hivra_brain_pages p
      where p.org_id = p_org_id
        and p.status = 'active'
        and p.pinned = false
        and p.source = any(p_sources)
      order by p.updated_at desc
      limit v_limit
    ) recent_rows;

  return jsonb_build_object(
    'pinned', v_pinned,
    'handoffs', v_handoffs,
    'apps', v_apps,
    'recent', v_recent
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Register named external MCP client as a first-class principal
-- ---------------------------------------------------------------------------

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
  if p_client_kind is null or p_client_kind not in ('claude_desktop', 'cursor', 'windsurf', 'local_cli', 'custom_app') then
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
-- Function permissions: service_role only
-- ---------------------------------------------------------------------------

revoke all on function
  public.hivra_brain_put_page(uuid, text, text, text, text, text, text[], boolean, text, text, uuid, text, integer, jsonb, text),
  public.hivra_brain_claim_handoff(uuid, text, text, integer, text, text, uuid, text, text),
  public.hivra_brain_brief(uuid, text[], integer),
  public.hivra_brain_register_external_client(uuid, text, text, text)
  from public, anon, authenticated;

grant execute on function
  public.hivra_brain_put_page(uuid, text, text, text, text, text, text[], boolean, text, text, uuid, text, integer, jsonb, text),
  public.hivra_brain_claim_handoff(uuid, text, text, integer, text, text, uuid, text, text),
  public.hivra_brain_brief(uuid, text[], integer),
  public.hivra_brain_register_external_client(uuid, text, text, text)
  to service_role;

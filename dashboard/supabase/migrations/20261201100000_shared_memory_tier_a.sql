-- Shared Memory System, Tier A (hivra_pg): per-org brain configuration,
-- Markdown pages with trigger-maintained full-text search, immutable revision
-- history, single-use join/token nonces, and per-agent enrollment tracking.
--
-- Design: docs/superpowers/specs/2026-12-01-shared-memory-system.md
-- Builds on Package B1 (20261008100000_agent_network_identity_policy.sql).
--
-- Access: service role only. Row level security is enabled with no policy,
-- every API role is revoked, and service_role may SELECT the tables but write
-- them only through the SECURITY DEFINER functions below.
--
-- Class: additive (new objects only), 100% idempotent on re-run.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.hivra_org_brain_config (
  org_id uuid primary key references public.hivra_orgs (id) on delete cascade,
  backend text not null default 'hivra_pg' check (backend in ('hivra_pg', 'gbrain')),
  migration_state text not null default 'idle' check (
    migration_state in ('idle', 'migrating_to_gbrain', 'migrating_to_hivra_pg', 'failed')
  ),
  shared_memory_opted_in_at timestamptz,
  shared_memory_consent_version text,
  shared_memory_opted_out_at timestamptz,
  auto_join_personal_default boolean not null default true,
  gbrain_endpoint text,
  gbrain_instance_id uuid,
  gbrain_pool_profile jsonb not null default '{}'::jsonb,
  max_pages integer not null default 2000 check (max_pages between 1 and 100000),
  updated_at timestamptz not null default clock_timestamp()
);

comment on table public.hivra_org_brain_config is
  'Per-organization shared memory backend, consent receipt, and Tier B (gbrain) routing metadata. Service role only.';

create table if not exists public.hivra_brain_pages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  source text not null check (
    source ~ '^(org|team/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|agent/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
  ),
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9/_-]{0,127}$'),
  title text not null check (char_length(title) between 1 and 240),
  page_type text not null default 'note',
  tags text[] not null default '{}',
  body_md text not null check (char_length(body_md) <= 65536),
  pinned boolean not null default false,
  status text not null default 'active' check (status in ('active', 'archived', 'superseded')),
  revision integer not null default 1 check (revision >= 1),
  created_by_principal_id uuid,
  created_by_user_id text,
  updated_by_principal_id uuid,
  updated_by_user_id text,
  search_tsv tsvector,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (org_id, source, slug)
);

comment on table public.hivra_brain_pages is
  'Tier A (hivra_pg) shared memory Markdown pages scoped by organization and source. Service role only.';

create index if not exists hivra_brain_pages_search_tsv_gin
  on public.hivra_brain_pages using gin (search_tsv);

create index if not exists hivra_brain_pages_org_source_status_updated_idx
  on public.hivra_brain_pages (org_id, source, status, updated_at desc);

create index if not exists hivra_brain_pages_org_pinned_active_idx
  on public.hivra_brain_pages (org_id, updated_at desc)
  where pinned and status = 'active';

create table if not exists public.hivra_brain_page_revisions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  page_id uuid not null references public.hivra_brain_pages (id) on delete cascade,
  revision integer not null check (revision >= 1),
  source text not null,
  slug text not null,
  title text not null,
  page_type text not null,
  tags text[] not null,
  body_md text not null,
  pinned boolean not null,
  status text not null,
  change_reason text,
  actor_principal_id uuid,
  actor_user_id text,
  created_at timestamptz not null default clock_timestamp(),
  unique (page_id, revision)
);

comment on table public.hivra_brain_page_revisions is
  'Append-only immutable revision log for shared memory pages. Deletable only during org or brain erasure.';

create index if not exists hivra_brain_page_revisions_org_page_idx
  on public.hivra_brain_page_revisions (org_id, page_id, revision desc);

create table if not exists public.hivra_brain_join_nonces (
  nonce text primary key,
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  principal_id uuid not null,
  purpose text not null check (purpose in ('join', 'token')),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (org_id, principal_id)
    references public.hivra_principals (org_id, id) on delete cascade
);

comment on table public.hivra_brain_join_nonces is
  'Single-use expiring nonces for agent key proof-of-possession join and token exchange.';

create index if not exists hivra_brain_join_nonces_principal_idx
  on public.hivra_brain_join_nonces (org_id, principal_id, expires_at);

create table if not exists public.hivra_brain_enrollments (
  agent_identity_id uuid primary key,
  org_id uuid not null references public.hivra_orgs (id) on delete cascade,
  user_id text not null,
  principal_id uuid,
  opted_out boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'enrolled', 'opted_out', 'revoked')),
  link_seeded_at timestamptz,
  updated_at timestamptz not null default clock_timestamp()
);

comment on table public.hivra_brain_enrollments is
  'Per-agent shared memory enrollment and opt-out state, plus link seed timestamp.';

create index if not exists hivra_brain_enrollments_org_user_idx
  on public.hivra_brain_enrollments (org_id, user_id);

-- ---------------------------------------------------------------------------
-- Triggers: search_tsv maintenance and immutable revision guards
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_pages_maintain_search_tsv()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  new.search_tsv :=
    setweight(to_tsvector('english', coalesce(new.title, '')), 'A')
    || setweight(
         to_tsvector(
           'english',
           coalesce(replace(new.slug, '/', ' '), '') || ' ' || array_to_string(coalesce(new.tags, '{}'), ' ')
         ),
         'B'
       )
    || setweight(to_tsvector('english', coalesce(new.body_md, '')), 'C');
  return new;
end;
$$;

drop trigger if exists hivra_brain_pages_search_tsv_trigger on public.hivra_brain_pages;
create trigger hivra_brain_pages_search_tsv_trigger
  before insert or update on public.hivra_brain_pages
  for each row execute function public.hivra_brain_pages_maintain_search_tsv();

create or replace function public.hivra_brain_guard_revisions()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_net_erase text := nullif(current_setting('hivra.net_erase_org', true), '');
  v_brain_erase text := nullif(current_setting('hivra.brain_erase_org', true), '');
begin
  if tg_op = 'DELETE' then
    if (v_net_erase is not null and v_net_erase = old.org_id::text)
       or (v_brain_erase is not null and v_brain_erase = old.org_id::text) then
      return old;
    end if;
  end if;
  raise exception 'hivra_brain: hivra_brain_page_revisions is append-only history' using errcode = 'HN405';
end;
$$;

create or replace function public.hivra_brain_guard_truncate()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  raise exception 'hivra_brain: % cannot be truncated', tg_table_name using errcode = 'HN405';
end;
$$;

drop trigger if exists hivra_brain_page_revisions_guard on public.hivra_brain_page_revisions;
create trigger hivra_brain_page_revisions_guard
  before update or delete on public.hivra_brain_page_revisions
  for each row execute function public.hivra_brain_guard_revisions();

drop trigger if exists hivra_brain_page_revisions_truncate_guard on public.hivra_brain_page_revisions;
create trigger hivra_brain_page_revisions_truncate_guard
  before truncate on public.hivra_brain_page_revisions
  for each statement execute function public.hivra_brain_guard_truncate();

-- ---------------------------------------------------------------------------
-- Internal helper: translate a B1 policy snapshot into a publish document
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_build_policy_doc(
  p_snapshot jsonb,
  p_network_enabled boolean,
  p_paused boolean,
  p_grants jsonb default null
)
returns jsonb
language sql
immutable
set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'settings', jsonb_build_object(
      'network_enabled', p_network_enabled,
      'paused', p_paused,
      'buzz_binding_default', p_snapshot -> 'settings' ->> 'buzzBindingDefault',
      'max_hop_depth', (p_snapshot -> 'settings' ->> 'maxHopDepth')::integer
    ),
    'groups', coalesce(p_snapshot -> 'groups', '[]'::jsonb),
    'group_members', coalesce((
      select jsonb_agg(jsonb_build_object(
        'group_id', m ->> 'groupId',
        'principal_id', m ->> 'principalId'
      ))
      from jsonb_array_elements(coalesce(p_snapshot -> 'groupMembers', '[]'::jsonb)) m
    ), '[]'::jsonb),
    'grants', coalesce(p_grants, coalesce((
      select jsonb_agg(jsonb_build_object(
        'layer', g ->> 'layer',
        'principal_id', g ->> 'principalId',
        'group_id', g ->> 'groupId',
        'source', g ->> 'source',
        'mode', g ->> 'mode'
      ))
      from jsonb_array_elements(coalesce(p_snapshot -> 'grants', '[]'::jsonb)) g
    ), '[]'::jsonb)),
    'edges', coalesce((
      select jsonb_agg(jsonb_build_object(
        'layer', e ->> 'layer',
        'from_principal_id', e ->> 'fromPrincipalId',
        'to_principal_id', e ->> 'toPrincipalId',
        'mode', e ->> 'mode',
        'max_messages_per_hour', case when e ->> 'maxMessagesPerHour' is null then null else (e ->> 'maxMessagesPerHour')::integer end,
        'max_concurrent_runs', case when e ->> 'maxConcurrentRuns' is null then null else (e ->> 'maxConcurrentRuns')::integer end
      ))
      from jsonb_array_elements(coalesce(p_snapshot -> 'edges', '[]'::jsonb)) e
    ), '[]'::jsonb)
  );
$$;

-- ---------------------------------------------------------------------------
-- Consent & personal-org policy helpers
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_opt_in_personal(
  p_user_id text,
  p_consent_version text,
  p_auto_join boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org uuid;
  v_current bigint;
  v_snap jsonb;
  v_doc jsonb;
  v_rev bigint;
begin
  if p_user_id is null or length(btrim(p_user_id)) = 0 then
    raise exception 'hivra_brain: user id is required' using errcode = 'HN422';
  end if;
  if p_consent_version is null or length(btrim(p_consent_version)) = 0 then
    raise exception 'hivra_brain: consent version is required' using errcode = 'HN422';
  end if;

  v_org := public.hivra_net_ensure_personal_org(p_user_id);

  insert into public.hivra_org_brain_config (
    org_id, shared_memory_opted_in_at, shared_memory_consent_version,
    shared_memory_opted_out_at, auto_join_personal_default, updated_at
  ) values (
    v_org, clock_timestamp(), btrim(p_consent_version), null, coalesce(p_auto_join, true), clock_timestamp()
  )
  on conflict (org_id) do update set
    shared_memory_opted_in_at = clock_timestamp(),
    shared_memory_consent_version = excluded.shared_memory_consent_version,
    shared_memory_opted_out_at = null,
    auto_join_personal_default = excluded.auto_join_personal_default,
    updated_at = clock_timestamp();

  select current_revision into v_current from public.hivra_orgs where id = v_org;
  v_snap := public.hivra_net_policy_snapshot(v_org, v_current);
  v_doc := public.hivra_brain_build_policy_doc(v_snap, true, false, null);

  v_rev := public.hivra_net_publish_policy_revision(
    v_org, v_current, p_user_id, 'shared memory personal opt-in', v_doc
  );

  perform public.hivra_net_record_responsibility(
    v_org, 'brain', 'hivra_cloud', 'hivra_cloud', 'hivra_cloud',
    'hivra_cloud', 'org', 'hivra_cloud', p_user_id,
    left('personal shared memory opt-in (' || btrim(p_consent_version) || ')', 500)
  );

  perform public.hivra_net_append_audit(
    v_org, 'brain.opt_in', p_user_id, null, null, 'brain:personal', 'allow',
    'consent:opt_in', null, v_rev, null, null,
    jsonb_build_object('consentVersion', btrim(p_consent_version), 'autoJoin', coalesce(p_auto_join, true))
  );

  return v_org;
end;
$$;

create or replace function public.hivra_brain_opt_out_personal(
  p_user_id text,
  p_pause_only boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org uuid;
  v_current bigint;
  v_snap jsonb;
  v_doc jsonb;
  v_rev bigint;
  v_pause boolean := coalesce(p_pause_only, false);
begin
  select id, current_revision into v_org, v_current
    from public.hivra_orgs
   where kind = 'personal' and personal_owner_user_id = p_user_id;

  if v_org is null then
    return null;
  end if;

  v_snap := public.hivra_net_policy_snapshot(v_org, v_current);

  if v_pause then
    v_doc := public.hivra_brain_build_policy_doc(
      v_snap,
      (v_snap -> 'settings' ->> 'networkEnabled')::boolean,
      true,
      null
    );
    v_rev := public.hivra_net_publish_policy_revision(
      v_org, v_current, p_user_id, 'shared memory paused', v_doc
    );
    perform public.hivra_net_append_audit(
      v_org, 'brain.pause', p_user_id, null, null, 'brain:personal', 'n/a',
      'consent:pause', null, v_rev, null, null, '{}'::jsonb
    );
  else
    v_doc := public.hivra_brain_build_policy_doc(
      v_snap,
      false,
      (v_snap -> 'settings' ->> 'paused')::boolean,
      null
    );
    v_rev := public.hivra_net_publish_policy_revision(
      v_org, v_current, p_user_id, 'shared memory personal opt-out', v_doc
    );

    insert into public.hivra_org_brain_config (
      org_id, shared_memory_opted_out_at, updated_at
    ) values (
      v_org, clock_timestamp(), clock_timestamp()
    )
    on conflict (org_id) do update set
      shared_memory_opted_out_at = clock_timestamp(),
      updated_at = clock_timestamp();

    perform public.hivra_net_append_audit(
      v_org, 'brain.opt_out', p_user_id, null, null, 'brain:personal', 'n/a',
      'consent:opt_out', null, v_rev, null, null, '{}'::jsonb
    );
  end if;

  return v_org;
end;
$$;

create or replace function public.hivra_brain_grant_personal_agent_org_write(
  p_org_id uuid,
  p_principal_id uuid,
  p_actor_user_id text
)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_kind text;
  v_current bigint;
  v_state text;
  v_snap jsonb;
  v_has_write boolean;
  v_grants jsonb;
  v_doc jsonb;
begin
  select kind, current_revision into v_kind, v_current
    from public.hivra_orgs
   where id = p_org_id;

  if v_kind is null then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;
  if v_kind <> 'personal' then
    raise exception 'hivra_brain: auto org write grant is only allowed for personal organizations' using errcode = 'HN403';
  end if;

  select state into v_state
    from public.hivra_principals
   where org_id = p_org_id and id = p_principal_id;

  if v_state is null then
    raise exception 'hivra_brain: unknown principal in organization' using errcode = 'HN404';
  end if;
  if v_state = 'left' then
    raise exception 'hivra_brain: cannot grant access to a principal that has left' using errcode = 'HN409';
  end if;

  v_snap := public.hivra_net_policy_snapshot(p_org_id, v_current);

  select exists (
    select 1
      from jsonb_array_elements(coalesce(v_snap -> 'grants', '[]'::jsonb)) g
     where g ->> 'layer' = 'ceiling'
       and g ->> 'principalId' = p_principal_id::text
       and g ->> 'source' = 'org'
       and g ->> 'mode' = 'write'
  ) into v_has_write;

  if v_has_write then
    return v_current;
  end if;

  select coalesce(jsonb_agg(item), '[]'::jsonb) into v_grants
    from (
      select jsonb_build_object(
        'layer', g ->> 'layer',
        'principal_id', g ->> 'principalId',
        'group_id', g ->> 'groupId',
        'source', g ->> 'source',
        'mode', g ->> 'mode'
      ) as item
      from jsonb_array_elements(coalesce(v_snap -> 'grants', '[]'::jsonb)) g
      where not (
        g ->> 'layer' = 'ceiling'
        and g ->> 'principalId' = p_principal_id::text
        and g ->> 'source' = 'org'
      )
      union all
      select jsonb_build_object(
        'layer', 'ceiling',
        'principal_id', p_principal_id::text,
        'group_id', null,
        'source', 'org',
        'mode', 'write'
      ) as item
    ) combined;

  v_doc := public.hivra_brain_build_policy_doc(
    v_snap,
    (v_snap -> 'settings' ->> 'networkEnabled')::boolean,
    (v_snap -> 'settings' ->> 'paused')::boolean,
    v_grants
  );

  return public.hivra_net_publish_policy_revision(
    p_org_id, v_current, p_actor_user_id, 'personal shared memory org write grant', v_doc
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Single-use nonces (join & token exchange)
-- ---------------------------------------------------------------------------

create or replace function public.hivra_brain_issue_nonce(
  p_org_id uuid,
  p_principal_id uuid,
  p_purpose text,
  p_ttl_seconds integer default 300
)
returns table (nonce text, expires_at timestamptz)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_state text;
  v_nonce text;
  v_expires timestamptz;
begin
  if p_purpose not in ('join', 'token') then
    raise exception 'hivra_brain: invalid nonce purpose' using errcode = 'HN422';
  end if;
  if p_ttl_seconds is null or p_ttl_seconds < 1 or p_ttl_seconds > 3600 then
    raise exception 'hivra_brain: nonce ttl must be between 1 and 3600 seconds' using errcode = 'HN422';
  end if;

  select state into v_state
    from public.hivra_principals
   where org_id = p_org_id and id = p_principal_id;

  if v_state is null then
    raise exception 'hivra_brain: unknown principal' using errcode = 'HN404';
  end if;
  if v_state = 'left' then
    raise exception 'hivra_brain: principal has left' using errcode = 'HN409';
  end if;

  v_nonce := encode(
    sha256(convert_to(
      gen_random_uuid()::text || ':' || gen_random_uuid()::text || ':' || clock_timestamp()::text,
      'UTF8'
    )),
    'hex'
  );
  v_expires := clock_timestamp() + make_interval(secs => p_ttl_seconds);

  insert into public.hivra_brain_join_nonces (nonce, org_id, principal_id, purpose, expires_at)
  values (v_nonce, p_org_id, p_principal_id, p_purpose, v_expires);

  return query select v_nonce, v_expires;
end;
$$;

create or replace function public.hivra_brain_consume_nonce(
  p_org_id uuid,
  p_principal_id uuid,
  p_purpose text,
  p_nonce text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if p_nonce is null or length(p_nonce) = 0 then
    return false;
  end if;

  update public.hivra_brain_join_nonces
     set consumed_at = clock_timestamp()
   where nonce = p_nonce
     and org_id = p_org_id
     and principal_id = p_principal_id
     and purpose = p_purpose
     and consumed_at is null
     and expires_at > clock_timestamp();

  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- Tier A page CRUD, search, brief, soft-delete, restore, and erasure
-- ---------------------------------------------------------------------------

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
  p_actor_user_id text default null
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
  v_existing public.hivra_brain_pages;
  v_page public.hivra_brain_pages;
  v_body text;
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
    select coalesce((select max_pages from public.hivra_org_brain_config where org_id = p_org_id), 2000)
      into v_max_pages;
    select count(*) into v_page_count
      from public.hivra_brain_pages
     where org_id = p_org_id;

    if v_page_count >= v_max_pages then
      raise exception 'hivra_brain: organization page limit (%) reached', v_max_pages using errcode = 'HN422';
    end if;

    insert into public.hivra_brain_pages (
      org_id, source, slug, title, page_type, tags, body_md, pinned, status,
      revision, created_by_principal_id, created_by_user_id,
      updated_by_principal_id, updated_by_user_id
    ) values (
      p_org_id, v_source, v_slug, v_title, v_page_type, v_tags, p_body_md,
      v_pinned, 'active', 1, p_actor_principal_id, p_actor_user_id,
      p_actor_principal_id, p_actor_user_id
    )
    returning * into v_page;
  else
    if v_mode = 'append' and char_length(v_existing.body_md) > 0 and char_length(p_body_md) > 0 then
      v_body := v_existing.body_md || E'\n\n' || p_body_md;
    elsif v_mode = 'append' and char_length(v_existing.body_md) > 0 then
      v_body := v_existing.body_md;
    else
      v_body := p_body_md;
    end if;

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
           updated_at = clock_timestamp()
     where id = v_existing.id
    returning * into v_page;
  end if;

  insert into public.hivra_brain_page_revisions (
    org_id, page_id, revision, source, slug, title, page_type, tags,
    body_md, pinned, status, change_reason, actor_principal_id, actor_user_id
  ) values (
    v_page.org_id, v_page.id, v_page.revision, v_page.source, v_page.slug,
    v_page.title, v_page.page_type, v_page.tags, v_page.body_md,
    v_page.pinned, v_page.status, p_change_reason, p_actor_principal_id, p_actor_user_id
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

create or replace function public.hivra_brain_get_page(
  p_org_id uuid,
  p_source text,
  p_slug text
)
returns public.hivra_brain_pages
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_page public.hivra_brain_pages;
begin
  select * into v_page
    from public.hivra_brain_pages
   where org_id = p_org_id
     and source = lower(btrim(coalesce(p_source, '')))
     and slug = lower(btrim(coalesce(p_slug, '')));

  return v_page;
end;
$$;

create or replace function public.hivra_brain_search_pages(
  p_org_id uuid,
  p_sources text[],
  p_query text,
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
  rank real
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_q text := btrim(coalesce(p_query, ''));
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 100));
  v_tsq tsquery;
  v_like text;
begin
  if v_q = '' or p_sources is null or coalesce(array_length(p_sources, 1), 0) = 0 then
    return;
  end if;

  v_tsq := websearch_to_tsquery('english', v_q);
  v_like := '%' || replace(replace(replace(v_q, E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%';

  return query
  select
    p.id,
    p.source,
    p.slug,
    p.title,
    p.page_type,
    p.tags,
    p.body_md,
    p.pinned,
    p.revision,
    p.updated_by_principal_id,
    p.updated_by_user_id,
    p.updated_at,
    (
      coalesce(
        case when v_tsq <> ''::tsquery and p.search_tsv @@ v_tsq then ts_rank_cd(p.search_tsv, v_tsq) else 0 end,
        0
      )
      + case when p.title ilike v_like escape E'\\' then 0.5 else 0 end
      + case when p.slug ilike v_like escape E'\\' then 0.35 else 0 end
      + case when p.body_md ilike v_like escape E'\\' then 0.1 else 0 end
      + case when p.pinned then 0.25 else 0 end
    )::real as rank
  from public.hivra_brain_pages p
  where p.org_id = p_org_id
    and p.status = 'active'
    and p.source = any(p_sources)
    and (
      (v_tsq <> ''::tsquery and p.search_tsv @@ v_tsq)
      or p.title ilike v_like escape E'\\'
      or p.slug ilike v_like escape E'\\'
      or p.body_md ilike v_like escape E'\\'
      or exists (select 1 from unnest(p.tags) t where t ilike v_like escape E'\\')
    )
  order by rank desc, p.updated_at desc
  limit v_limit;
end;
$$;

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
  v_recent jsonb;
begin
  if p_sources is null or coalesce(array_length(p_sources, 1), 0) = 0 then
    return jsonb_build_object('pinned', '[]'::jsonb, 'recent', '[]'::jsonb);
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

  return jsonb_build_object('pinned', v_pinned, 'recent', v_recent);
end;
$$;

create or replace function public.hivra_brain_list_pages(
  p_org_id uuid,
  p_sources text[],
  p_tag text default null,
  p_pinned_only boolean default false,
  p_include_archived boolean default false,
  p_limit integer default 50
)
returns setof public.hivra_brain_pages
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 200));
  v_tag text := nullif(btrim(coalesce(p_tag, '')), '');
begin
  if p_sources is null or coalesce(array_length(p_sources, 1), 0) = 0 then
    return;
  end if;

  return query
  select p.*
    from public.hivra_brain_pages p
   where p.org_id = p_org_id
     and p.source = any(p_sources)
     and (coalesce(p_include_archived, false) or p.status = 'active')
     and (not coalesce(p_pinned_only, false) or p.pinned = true)
     and (v_tag is null or v_tag = any(p.tags))
   order by p.pinned desc, p.updated_at desc
   limit v_limit;
end;
$$;

create or replace function public.hivra_brain_forget_page(
  p_org_id uuid,
  p_source text,
  p_slug text,
  p_reason text default null,
  p_actor_principal_id uuid default null,
  p_actor_user_id text default null
)
returns public.hivra_brain_pages
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_existing public.hivra_brain_pages;
  v_page public.hivra_brain_pages;
begin
  select * into v_existing
    from public.hivra_brain_pages
   where org_id = p_org_id
     and source = lower(btrim(coalesce(p_source, '')))
     and slug = lower(btrim(coalesce(p_slug, '')))
   for update;

  if not found then
    raise exception 'hivra_brain: page not found' using errcode = 'HN404';
  end if;

  update public.hivra_brain_pages
     set status = 'archived',
         revision = v_existing.revision + 1,
         updated_by_principal_id = p_actor_principal_id,
         updated_by_user_id = p_actor_user_id,
         updated_at = clock_timestamp()
   where id = v_existing.id
  returning * into v_page;

  insert into public.hivra_brain_page_revisions (
    org_id, page_id, revision, source, slug, title, page_type, tags,
    body_md, pinned, status, change_reason, actor_principal_id, actor_user_id
  ) values (
    v_page.org_id, v_page.id, v_page.revision, v_page.source, v_page.slug,
    v_page.title, v_page.page_type, v_page.tags, v_page.body_md,
    v_page.pinned, v_page.status, coalesce(p_reason, 'archived'),
    p_actor_principal_id, p_actor_user_id
  );

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.page.forget',
    p_actor_user_id,
    p_actor_principal_id,
    null,
    left(v_page.source || '/' || v_page.slug, 256),
    'allow',
    'brain:forget',
    left(p_reason, 500),
    null,
    null,
    null,
    jsonb_build_object('pageId', v_page.id, 'revision', v_page.revision)
  );

  return v_page;
end;
$$;

create or replace function public.hivra_brain_restore_revision(
  p_org_id uuid,
  p_page_id uuid,
  p_target_revision integer,
  p_actor_user_id text
)
returns public.hivra_brain_pages
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_existing public.hivra_brain_pages;
  v_target public.hivra_brain_page_revisions;
  v_page public.hivra_brain_pages;
  v_digest text;
  v_size integer;
begin
  select * into v_existing
    from public.hivra_brain_pages
   where org_id = p_org_id and id = p_page_id
   for update;

  if not found then
    raise exception 'hivra_brain: page not found' using errcode = 'HN404';
  end if;

  select * into v_target
    from public.hivra_brain_page_revisions
   where org_id = p_org_id and page_id = p_page_id and revision = p_target_revision;

  if not found then
    raise exception 'hivra_brain: target revision not found' using errcode = 'HN404';
  end if;

  update public.hivra_brain_pages
     set title = v_target.title,
         page_type = v_target.page_type,
         tags = v_target.tags,
         body_md = v_target.body_md,
         pinned = v_target.pinned,
         status = 'active',
         revision = v_existing.revision + 1,
         updated_by_principal_id = null,
         updated_by_user_id = p_actor_user_id,
         updated_at = clock_timestamp()
   where id = v_existing.id
  returning * into v_page;

  insert into public.hivra_brain_page_revisions (
    org_id, page_id, revision, source, slug, title, page_type, tags,
    body_md, pinned, status, change_reason, actor_principal_id, actor_user_id
  ) values (
    v_page.org_id, v_page.id, v_page.revision, v_page.source, v_page.slug,
    v_page.title, v_page.page_type, v_page.tags, v_page.body_md,
    v_page.pinned, v_page.status, 'restored from revision ' || p_target_revision::text,
    null, p_actor_user_id
  );

  v_digest := encode(sha256(convert_to(v_page.body_md, 'UTF8')), 'hex');
  v_size := octet_length(v_page.body_md);

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.page.restore',
    p_actor_user_id,
    null,
    null,
    left(v_page.source || '/' || v_page.slug, 256),
    'allow',
    'brain:restore',
    'restored from revision ' || p_target_revision::text,
    null,
    v_digest,
    v_size,
    jsonb_build_object(
      'pageId', v_page.id,
      'revision', v_page.revision,
      'restoredFromRevision', p_target_revision
    )
  );

  return v_page;
end;
$$;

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

create or replace function public.hivra_brain_set_backend(
  p_org_id uuid,
  p_backend text,
  p_migration_state text,
  p_gbrain_endpoint text default null,
  p_gbrain_instance_id uuid default null,
  p_gbrain_pool_profile jsonb default null,
  p_actor_user_id text default null
)
returns public.hivra_org_brain_config
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_cfg public.hivra_org_brain_config;
begin
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;

  insert into public.hivra_org_brain_config (
    org_id, backend, migration_state, gbrain_endpoint,
    gbrain_instance_id, gbrain_pool_profile, updated_at
  ) values (
    p_org_id, p_backend, p_migration_state, p_gbrain_endpoint,
    p_gbrain_instance_id, coalesce(p_gbrain_pool_profile, '{}'::jsonb), clock_timestamp()
  )
  on conflict (org_id) do update set
    backend = excluded.backend,
    migration_state = excluded.migration_state,
    gbrain_endpoint = excluded.gbrain_endpoint,
    gbrain_instance_id = excluded.gbrain_instance_id,
    gbrain_pool_profile = coalesce(p_gbrain_pool_profile, public.hivra_org_brain_config.gbrain_pool_profile),
    updated_at = clock_timestamp()
  returning * into v_cfg;

  perform public.hivra_net_append_audit(
    p_org_id,
    'brain.backend.set',
    p_actor_user_id,
    null,
    null,
    'brain:config',
    'n/a',
    'brain:backend',
    null,
    null,
    null,
    null,
    jsonb_build_object('backend', p_backend, 'migrationState', p_migration_state)
  );

  return v_cfg;
end;
$$;

create or replace function public.hivra_brain_record_enrollment(
  p_agent_identity_id uuid,
  p_org_id uuid,
  p_user_id text,
  p_principal_id uuid default null,
  p_opted_out boolean default false,
  p_status text default 'pending',
  p_link_seeded boolean default false
)
returns public.hivra_brain_enrollments
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.hivra_brain_enrollments;
begin
  if not exists (select 1 from public.hivra_orgs where id = p_org_id) then
    raise exception 'hivra_brain: unknown organization' using errcode = 'HN404';
  end if;

  insert into public.hivra_brain_enrollments (
    agent_identity_id, org_id, user_id, principal_id, opted_out, status,
    link_seeded_at, updated_at
  ) values (
    p_agent_identity_id, p_org_id, p_user_id, p_principal_id,
    coalesce(p_opted_out, false), coalesce(p_status, 'pending'),
    case when coalesce(p_link_seeded, false) then clock_timestamp() else null end,
    clock_timestamp()
  )
  on conflict (agent_identity_id) do update set
    org_id = excluded.org_id,
    user_id = excluded.user_id,
    principal_id = coalesce(excluded.principal_id, public.hivra_brain_enrollments.principal_id),
    opted_out = excluded.opted_out,
    status = excluded.status,
    link_seeded_at = case
      when coalesce(p_link_seeded, false) then clock_timestamp()
      else public.hivra_brain_enrollments.link_seeded_at
    end,
    updated_at = clock_timestamp()
  returning * into v_row;

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- Access: service role only (matches B1 posture)
-- ---------------------------------------------------------------------------

alter table public.hivra_org_brain_config enable row level security;
alter table public.hivra_brain_pages enable row level security;
alter table public.hivra_brain_page_revisions enable row level security;
alter table public.hivra_brain_join_nonces enable row level security;
alter table public.hivra_brain_enrollments enable row level security;

revoke all on
  public.hivra_org_brain_config,
  public.hivra_brain_pages,
  public.hivra_brain_page_revisions,
  public.hivra_brain_join_nonces,
  public.hivra_brain_enrollments
  from public, anon, authenticated, service_role;

grant select on
  public.hivra_org_brain_config,
  public.hivra_brain_pages,
  public.hivra_brain_page_revisions,
  public.hivra_brain_join_nonces,
  public.hivra_brain_enrollments
  to service_role;

revoke all on function
  public.hivra_brain_pages_maintain_search_tsv(),
  public.hivra_brain_guard_revisions(),
  public.hivra_brain_guard_truncate(),
  public.hivra_brain_build_policy_doc(jsonb, boolean, boolean, jsonb)
  from public, anon, authenticated, service_role;

revoke all on function
  public.hivra_brain_opt_in_personal(text, text, boolean),
  public.hivra_brain_opt_out_personal(text, boolean),
  public.hivra_brain_grant_personal_agent_org_write(uuid, uuid, text),
  public.hivra_brain_issue_nonce(uuid, uuid, text, integer),
  public.hivra_brain_consume_nonce(uuid, uuid, text, text),
  public.hivra_brain_put_page(uuid, text, text, text, text, text, text[], boolean, text, text, uuid, text),
  public.hivra_brain_get_page(uuid, text, text),
  public.hivra_brain_search_pages(uuid, text[], text, integer),
  public.hivra_brain_brief(uuid, text[], integer),
  public.hivra_brain_list_pages(uuid, text[], text, boolean, boolean, integer),
  public.hivra_brain_forget_page(uuid, text, text, text, uuid, text),
  public.hivra_brain_restore_revision(uuid, uuid, integer, text),
  public.hivra_brain_erase_all_pages(uuid, text),
  public.hivra_brain_set_backend(uuid, text, text, text, uuid, jsonb, text),
  public.hivra_brain_record_enrollment(uuid, uuid, text, uuid, boolean, text, boolean)
  from public, anon, authenticated;

grant execute on function
  public.hivra_brain_opt_in_personal(text, text, boolean),
  public.hivra_brain_opt_out_personal(text, boolean),
  public.hivra_brain_grant_personal_agent_org_write(uuid, uuid, text),
  public.hivra_brain_issue_nonce(uuid, uuid, text, integer),
  public.hivra_brain_consume_nonce(uuid, uuid, text, text),
  public.hivra_brain_put_page(uuid, text, text, text, text, text, text[], boolean, text, text, uuid, text),
  public.hivra_brain_get_page(uuid, text, text),
  public.hivra_brain_search_pages(uuid, text[], text, integer),
  public.hivra_brain_brief(uuid, text[], integer),
  public.hivra_brain_list_pages(uuid, text[], text, boolean, boolean, integer),
  public.hivra_brain_forget_page(uuid, text, text, text, uuid, text),
  public.hivra_brain_restore_revision(uuid, uuid, integer, text),
  public.hivra_brain_erase_all_pages(uuid, text),
  public.hivra_brain_set_backend(uuid, text, text, text, uuid, jsonb, text),
  public.hivra_brain_record_enrollment(uuid, uuid, text, uuid, boolean, text, boolean)
  to service_role;

-- Append-only migration: true incident resolution timestamps (`resolved_at`)
-- and reopen-safe MTTR ledger (`public.ops_event_resolutions`) for `ops_events`.
--
-- Keeps `archived_at` inbox queries and fatal alert dedupe (`ops-fatal-admin.ts`)
-- 100% intact while separating incident resolution semantics (`resolved_at`,
-- `resolved_by`, `resolution_reason`, `release_sha`, `incident_opened_at`) from
-- inbox dismissal, healthy-probe sentinels, quota counters, expired unresolved
-- sweeps, and verdict-guard compensations.

set local lock_timeout = '5s';

-- 1. Extend public.ops_events without a table-wide rewrite/backfill:
--    `incident_opened_at` stays nullable at the column level (populated on
--    insert/reopen by trigger, with coalesce(incident_opened_at, first_seen_at,
--    created_at) fallback for pre-migration rows). Because migration runners
--    wrap each file in one transaction, ADD COLUMN / ADD CONSTRAINT ... NOT VALID
--    retains ACCESS EXCLUSIVE for this transaction under lock_timeout = '5s';
--    combining all four VALIDATE CONSTRAINT clauses validates them in a single scan.
alter table public.ops_events
    add column if not exists incident_opened_at timestamptz,
    add column if not exists resolved_at timestamptz,
    add column if not exists resolved_by text,
    add column if not exists resolution_reason text,
    add column if not exists release_sha text;

do $$
begin
    if not exists (
        select 1
          from pg_catalog.pg_constraint
         where conname = 'ops_events_resolution_reason_check'
           and conrelid = 'public.ops_events'::regclass
    ) then
        alter table public.ops_events
            add constraint ops_events_resolution_reason_check
            check (
                resolution_reason is null
                or resolution_reason in (
                    'fixed',
                    'rollback',
                    'auto_recovered',
                    'manual_archive',
                    'false_positive',
                    'superseded_verdict',
                    'quota_counter',
                    'expired_unresolved',
                    'stale_no_new_receipts'
                )
            ) not valid;
    end if;

    if not exists (
        select 1
          from pg_catalog.pg_constraint
         where conname = 'ops_events_resolved_by_len_check'
           and conrelid = 'public.ops_events'::regclass
    ) then
        alter table public.ops_events
            add constraint ops_events_resolved_by_len_check
            check (
                resolved_by is null
                or char_length(btrim(resolved_by, E' \t\n\r')) between 1 and 128
            ) not valid;
    end if;

    if not exists (
        select 1
          from pg_catalog.pg_constraint
         where conname = 'ops_events_release_sha_len_check'
           and conrelid = 'public.ops_events'::regclass
    ) then
        alter table public.ops_events
            add constraint ops_events_release_sha_len_check
            check (
                release_sha is null
                or char_length(btrim(release_sha, E' \t\n\r')) between 1 and 128
            ) not valid;
    end if;

    if not exists (
        select 1
          from pg_catalog.pg_constraint
         where conname = 'ops_events_resolved_requires_archived_check'
           and conrelid = 'public.ops_events'::regclass
    ) then
        alter table public.ops_events
            add constraint ops_events_resolved_requires_archived_check
            check (resolved_at is null or archived_at is not null) not valid;
    end if;
end;
$$;

alter table public.ops_events
    validate constraint ops_events_resolution_reason_check,
    validate constraint ops_events_resolved_by_len_check,
    validate constraint ops_events_release_sha_len_check,
    validate constraint ops_events_resolved_requires_archived_check;

create index if not exists ops_events_severity_resolved_at_idx
    on public.ops_events (severity, resolved_at desc)
    where resolved_at is not null;

-- 2. Append-only resolution history ledger so reopening a fingerprint never
--    erases prior incident MTTR measurements.
create table if not exists public.ops_event_resolutions (
    id uuid primary key default gen_random_uuid(),
    ops_event_id uuid references public.ops_events(id) on delete set null,
    fingerprint text not null,
    source text not null,
    severity text not null check (severity in ('info', 'warn', 'error', 'fatal')),
    environment text not null default 'unknown',
    opened_at timestamptz not null,
    resolved_at timestamptz not null,
    duration_ms bigint not null check (duration_ms >= 0),
    resolved_by text check (
        resolved_by is null or char_length(btrim(resolved_by, E' \t\n\r')) between 1 and 128
    ),
    resolution_reason text not null check (
        resolution_reason in (
            'fixed',
            'rollback',
            'auto_recovered',
            'manual_archive',
            'false_positive',
            'superseded_verdict',
            'quota_counter',
            'expired_unresolved',
            'stale_no_new_receipts'
        )
    ),
    release_sha text check (
        release_sha is null or char_length(btrim(release_sha, E' \t\n\r')) between 1 and 128
    ),
    occurrence_count integer not null default 1 check (occurrence_count >= 0),
    created_at timestamptz not null default pg_catalog.now(),
    constraint ops_event_resolutions_resolved_after_opened check (resolved_at >= opened_at),
    constraint ops_event_resolutions_cycle_uniq unique (fingerprint, opened_at, resolved_at)
);

create index if not exists ops_event_resolutions_resolved_at_idx
    on public.ops_event_resolutions (resolved_at desc);

create index if not exists ops_event_resolutions_severity_resolved_idx
    on public.ops_event_resolutions (severity, resolved_at desc);

create index if not exists ops_event_resolutions_event_resolved_idx
    on public.ops_event_resolutions (ops_event_id, resolved_at desc)
    where ops_event_id is not null;

create index if not exists ops_event_resolutions_fingerprint_resolved_idx
    on public.ops_event_resolutions (fingerprint, resolved_at desc);

alter table public.ops_event_resolutions enable row level security;

revoke all on table public.ops_event_resolutions from public, anon, authenticated, service_role;
grant select, insert on table public.ops_event_resolutions to service_role;

-- 3. Enforce append-only immutability on ops_event_resolutions while still
--    allowing parent ops_events deletion to run ON DELETE SET NULL cleanly
--    (verifying the parent row no longer exists).
create or replace function public.ops_event_resolutions_immutable_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if TG_OP = 'DELETE' then
        raise exception 'public.ops_event_resolutions is append-only; deletes are not allowed';
    end if;

    if TG_OP = 'UPDATE' then
        if OLD.ops_event_id is not null
           and NEW.ops_event_id is null
           and not exists (
               select 1
                 from public.ops_events e
                where e.id = OLD.ops_event_id
           )
           and NEW.id is not distinct from OLD.id
           and NEW.fingerprint is not distinct from OLD.fingerprint
           and NEW.source is not distinct from OLD.source
           and NEW.severity is not distinct from OLD.severity
           and NEW.environment is not distinct from OLD.environment
           and NEW.opened_at is not distinct from OLD.opened_at
           and NEW.resolved_at is not distinct from OLD.resolved_at
           and NEW.duration_ms is not distinct from OLD.duration_ms
           and NEW.resolved_by is not distinct from OLD.resolved_by
           and NEW.resolution_reason is not distinct from OLD.resolution_reason
           and NEW.release_sha is not distinct from OLD.release_sha
           and NEW.occurrence_count is not distinct from OLD.occurrence_count
           and NEW.created_at is not distinct from OLD.created_at
        then
            return NEW;
        end if;
        raise exception 'public.ops_event_resolutions is append-only; updates are not allowed';
    end if;

    return NEW;
end;
$$;

drop trigger if exists ops_event_resolutions_immutable_trg on public.ops_event_resolutions;
create trigger ops_event_resolutions_immutable_trg
    before update or delete on public.ops_event_resolutions
    for each row
    execute function public.ops_event_resolutions_immutable_guard();

-- 4. Maintain incident_opened_at and resolved_* lifecycle transitions on ops_events.
create or replace function public.ops_events_init_cycle_before_insert()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
    v_closed_reason text;
begin
    NEW.incident_opened_at := coalesce(NEW.incident_opened_at, NEW.first_seen_at, pg_catalog.now());

    if NEW.archived_at is null and NEW.resolved_at is null then
        if pg_catalog.jsonb_typeof(NEW.metadata) = 'object'
           and NEW.metadata ? 'closed_reason'
        then
            NEW.metadata := NEW.metadata - 'closed_reason';
        end if;
    elsif NEW.resolved_at is not null then
        if NEW.resolved_at < NEW.incident_opened_at then
            NEW.resolved_at := NEW.incident_opened_at;
        end if;
        if NEW.archived_at is null or NEW.archived_at < NEW.resolved_at then
            NEW.archived_at := NEW.resolved_at;
        end if;
        NEW.resolved_by := left(
            coalesce(
                nullif(btrim(NEW.resolved_by, E' \t\n\r'), ''),
                nullif(btrim(NEW.archived_by_user_id, E' \t\n\r'), '')
            ),
            128
        );
        if NEW.resolution_reason is null then
            if pg_catalog.jsonb_typeof(NEW.metadata) = 'object' then
                v_closed_reason := nullif(NEW.metadata->>'closed_reason', '');
            end if;
            NEW.resolution_reason := case
                when NEW.resolved_by is not null then 'manual_archive'
                when v_closed_reason in (
                    'fixed',
                    'rollback',
                    'auto_recovered',
                    'manual_archive',
                    'false_positive',
                    'superseded_verdict',
                    'quota_counter',
                    'expired_unresolved',
                    'stale_no_new_receipts'
                ) then v_closed_reason
                else 'auto_recovered'
            end;
        end if;
    end if;

    return NEW;
end;
$$;

drop trigger if exists ops_events_init_cycle_before_insert_trg on public.ops_events;
create trigger ops_events_init_cycle_before_insert_trg
    before insert on public.ops_events
    for each row
    execute function public.ops_events_init_cycle_before_insert();

create or replace function public.ops_events_track_lifecycle_before_update()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
    v_closed_reason text;
    v_effective_resolved_at timestamptz;
    v_opened_at timestamptz;
begin
    -- Case A: Reopen of a previously archived row always starts a clean new cycle.
    -- Unconditionally clears archived_by_user_id and all active-cycle resolution
    -- fields so stale Cycle 1 metadata can never leak into Cycle 2.
    if OLD.archived_at is not null and NEW.archived_at is null then
        if NEW.incident_opened_at is null
           or NEW.incident_opened_at is not distinct from OLD.incident_opened_at
        then
            if NEW.last_seen_at is distinct from OLD.last_seen_at
               and NEW.last_seen_at >= OLD.archived_at
            then
                NEW.incident_opened_at := NEW.last_seen_at;
            else
                NEW.incident_opened_at := pg_catalog.now();
            end if;
        end if;
        NEW.archived_by_user_id := null;
        NEW.resolved_at := null;
        NEW.resolved_by := null;
        NEW.resolution_reason := null;
        NEW.release_sha := null;
        if pg_catalog.jsonb_typeof(NEW.metadata) = 'object'
           and NEW.metadata ? 'closed_reason'
        then
            NEW.metadata := NEW.metadata - 'closed_reason';
        end if;
        return NEW;
    end if;

    -- Case B: Open -> closed transition (explicit resolved_at or legacy archived_at close).
    if OLD.archived_at is null and (NEW.archived_at is not null or NEW.resolved_at is not null) then
        -- Clock-independent verdictGuard reopen-compensation detector: rolling back
        -- a reopened pre-migration archived row restores occurrence_count to the
        -- pre-reopen value (< OLD.occurrence_count) with resolved_at still null.
        if NEW.resolved_at is null
           and coalesce(NEW.occurrence_count, 0) < coalesce(OLD.occurrence_count, 0)
        then
            return NEW;
        end if;

        v_opened_at := coalesce(NEW.incident_opened_at, OLD.incident_opened_at, NEW.first_seen_at, OLD.first_seen_at, NEW.created_at, pg_catalog.now());
        NEW.incident_opened_at := v_opened_at;

        v_effective_resolved_at := coalesce(NEW.resolved_at, NEW.archived_at, pg_catalog.now());
        if v_effective_resolved_at < v_opened_at then
            v_effective_resolved_at := v_opened_at;
        end if;

        NEW.resolved_at := v_effective_resolved_at;
        if NEW.archived_at is null or NEW.archived_at < v_effective_resolved_at then
            NEW.archived_at := v_effective_resolved_at;
        end if;
        NEW.resolved_by := left(
            coalesce(
                nullif(btrim(NEW.resolved_by, E' \t\n\r'), ''),
                nullif(btrim(NEW.archived_by_user_id, E' \t\n\r'), '')
            ),
            128
        );

        if NEW.resolution_reason is null then
            if pg_catalog.jsonb_typeof(NEW.metadata) = 'object'
               and (NEW.metadata->>'closed_reason') is distinct from (
                   case
                       when pg_catalog.jsonb_typeof(OLD.metadata) = 'object' then OLD.metadata->>'closed_reason'
                       else null
                   end
               )
            then
                v_closed_reason := nullif(NEW.metadata->>'closed_reason', '');
            end if;
            NEW.resolution_reason := case
                when NEW.resolved_by is not null then 'manual_archive'
                when v_closed_reason in (
                    'fixed',
                    'rollback',
                    'auto_recovered',
                    'manual_archive',
                    'false_positive',
                    'superseded_verdict',
                    'quota_counter',
                    'expired_unresolved',
                    'stale_no_new_receipts'
                ) then v_closed_reason
                else 'auto_recovered'
            end;
        end if;
        return NEW;
    end if;

    -- Case C: Deliberate backfill of resolved_at onto a legacy pre-migration archived row.
    -- Preserves non-incident sentinel classifications (quota_counter / 0-occurrence probes).
    if OLD.archived_at is not null
       and NEW.archived_at is not null
       and OLD.resolved_at is null
       and NEW.resolved_at is not null
    then
        v_opened_at := coalesce(NEW.incident_opened_at, OLD.incident_opened_at, NEW.first_seen_at, OLD.first_seen_at, NEW.created_at, pg_catalog.now());
        NEW.incident_opened_at := v_opened_at;
        if NEW.resolved_at < v_opened_at then
            NEW.resolved_at := v_opened_at;
        end if;
        if NEW.archived_at < NEW.resolved_at then
            NEW.archived_at := NEW.resolved_at;
        end if;
        NEW.resolved_by := left(
            coalesce(
                nullif(btrim(NEW.resolved_by, E' \t\n\r'), ''),
                nullif(btrim(NEW.archived_by_user_id, E' \t\n\r'), '')
            ),
            128
        );
        if pg_catalog.jsonb_typeof(NEW.metadata) = 'object' then
            v_closed_reason := nullif(NEW.metadata->>'closed_reason', '');
        end if;
        if (
            v_closed_reason = 'quota_counter'
            and OLD.archived_by_user_id is null
            and NEW.resolved_by is null
        ) or coalesce(OLD.occurrence_count, 0) = 0 then
            NEW.resolution_reason := coalesce(
                case
                    when NEW.resolution_reason in (
                        'quota_counter',
                        'superseded_verdict',
                        'false_positive',
                        'expired_unresolved',
                        'stale_no_new_receipts'
                    ) then NEW.resolution_reason
                    else null
                end,
                case
                    when v_closed_reason in (
                        'quota_counter',
                        'superseded_verdict',
                        'false_positive',
                        'expired_unresolved',
                        'stale_no_new_receipts'
                    ) then v_closed_reason
                    else null
                end,
                'quota_counter'
            );
        elsif NEW.resolution_reason is null then
            NEW.resolution_reason := case
                when NEW.resolved_by is not null then 'manual_archive'
                when v_closed_reason in (
                    'fixed',
                    'rollback',
                    'auto_recovered',
                    'manual_archive',
                    'false_positive',
                    'superseded_verdict',
                    'quota_counter',
                    'expired_unresolved',
                    'stale_no_new_receipts'
                ) then v_closed_reason
                else 'auto_recovered'
            end;
        end if;
        return NEW;
    end if;

    -- Case D: Row was already closed and resolved; lock archive & resolution fields
    -- so a redundant archive cannot overwrite archived_at or drift ops_events from
    -- its immutable ops_event_resolutions entry — while still allowing
    -- `box.public_probe.unreachable` monotonic healthy-verdict watermarks to advance
    -- `archived_at` without touching `resolved_*`.
    if OLD.archived_at is not null
       and NEW.archived_at is not null
       and OLD.resolved_at is not null
    then
        if not (
            OLD.source = 'box.public_probe.unreachable'
            and NEW.archived_at > OLD.archived_at
            and NEW.resolved_at is not distinct from OLD.resolved_at
            and NEW.archived_by_user_id is not distinct from OLD.archived_by_user_id
        ) then
            NEW.archived_at := OLD.archived_at;
        end if;
        NEW.archived_by_user_id := OLD.archived_by_user_id;
        NEW.resolved_at := OLD.resolved_at;
        NEW.resolved_by := OLD.resolved_by;
        NEW.resolution_reason := OLD.resolution_reason;
        NEW.release_sha := OLD.release_sha;
        NEW.incident_opened_at := OLD.incident_opened_at;
        return NEW;
    end if;

    -- Case E: Open-to-open refreshes unconditionally strip closed_reason so
    -- stale or spoofed metadata on an open row cannot hijack a future automated close.
    if OLD.archived_at is null
       and NEW.archived_at is null
       and NEW.resolved_at is null
       and pg_catalog.jsonb_typeof(NEW.metadata) = 'object'
       and NEW.metadata ? 'closed_reason'
    then
        NEW.metadata := NEW.metadata - 'closed_reason';
    end if;

    return NEW;
end;
$$;

drop trigger if exists ops_events_track_lifecycle_before_update_trg on public.ops_events;
create trigger ops_events_track_lifecycle_before_update_trg
    before update on public.ops_events
    for each row
    execute function public.ops_events_track_lifecycle_before_update();

create or replace function public.ops_events_record_resolution_after_write()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
    v_opened_at timestamptz;
    v_duration_ms bigint;
begin
    if NEW.resolved_at is null then
        return null;
    end if;

    if TG_OP = 'UPDATE' and OLD.resolved_at is not null and NEW.resolved_at is not distinct from OLD.resolved_at then
        return null;
    end if;

    v_opened_at := least(
        coalesce(NEW.incident_opened_at, NEW.first_seen_at, NEW.created_at, NEW.resolved_at),
        NEW.resolved_at
    );
    v_duration_ms := greatest(
        0::bigint,
        floor(extract(epoch from (NEW.resolved_at - v_opened_at)) * 1000)::bigint
    );

    insert into public.ops_event_resolutions (
        ops_event_id,
        fingerprint,
        source,
        severity,
        environment,
        opened_at,
        resolved_at,
        duration_ms,
        resolved_by,
        resolution_reason,
        release_sha,
        occurrence_count
    )
    values (
        NEW.id,
        NEW.fingerprint,
        NEW.source,
        NEW.severity,
        NEW.environment,
        v_opened_at,
        NEW.resolved_at,
        v_duration_ms,
        NEW.resolved_by,
        coalesce(NEW.resolution_reason, 'manual_archive'),
        NEW.release_sha,
        greatest(0, coalesce(NEW.occurrence_count, 1))
    )
    on conflict (fingerprint, opened_at, resolved_at) do nothing;

    return null;
end;
$$;

drop trigger if exists ops_events_record_resolution_after_write_trg on public.ops_events;
create trigger ops_events_record_resolution_after_write_trg
    after insert or update on public.ops_events
    for each row
    execute function public.ops_events_record_resolution_after_write();

-- 5. Read-only MTTR summary RPC with bounded lookback, strict parameter
--    validation, consistent half-away-from-zero numeric rounding, and explicit
--    non-MTTR reason exclusions.
create or replace function public.get_ops_events_mttr(
    p_since timestamptz default null,
    p_until timestamptz default null,
    p_severity text default 'fatal',
    p_environment text default null
)
returns table (
    resolved_count bigint,
    excluded_count bigint,
    mean_mttr_ms bigint,
    p50_mttr_ms bigint,
    p95_mttr_ms bigint,
    min_mttr_ms bigint,
    max_mttr_ms bigint,
    open_count bigint
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
    v_until timestamptz := coalesce(p_until, pg_catalog.now());
    v_since timestamptz := coalesce(p_since, v_until - interval '7 days');
    v_environment text := null;
begin
    if v_since > v_until then
        raise exception 'p_since must be less than or equal to p_until';
    end if;
    if (v_until - v_since) > interval '366 days' then
        raise exception 'MTTR query window must not exceed 366 days';
    end if;
    if p_severity is not null and p_severity not in ('info', 'warn', 'error', 'fatal') then
        raise exception 'invalid severity filter';
    end if;
    if p_environment is not null then
        v_environment := btrim(p_environment, E' \t\n\r');
        if v_environment = '' or char_length(v_environment) > 64 then
            raise exception 'invalid environment filter';
        end if;
    end if;

    return query
    with windowed as (
        select
            r.duration_ms,
            r.resolution_reason
        from public.ops_event_resolutions r
        where r.resolved_at >= v_since
          and r.resolved_at <= v_until
          and (p_severity is null or r.severity = p_severity)
          and (v_environment is null or r.environment = v_environment)
    ),
    eligible as (
        select w.duration_ms
        from windowed w
        where w.resolution_reason not in (
            'false_positive',
            'superseded_verdict',
            'quota_counter',
            'expired_unresolved',
            'stale_no_new_receipts'
        )
    ),
    excluded as (
        select count(*)::bigint as excluded_count
        from windowed w
        where w.resolution_reason in (
            'false_positive',
            'superseded_verdict',
            'quota_counter',
            'expired_unresolved',
            'stale_no_new_receipts'
        )
    ),
    open_incidents as (
        select count(*)::bigint as open_count
        from public.ops_events e
        where e.archived_at is null
          and e.resolved_at is null
          and (p_severity is null or e.severity = p_severity)
          and (v_environment is null or e.environment = v_environment)
    )
    select
        count(e.duration_ms)::bigint as resolved_count,
        (select ex.excluded_count from excluded ex) as excluded_count,
        round(avg(e.duration_ms))::bigint as mean_mttr_ms,
        round((percentile_cont(0.50) within group (order by e.duration_ms))::numeric)::bigint as p50_mttr_ms,
        round((percentile_cont(0.95) within group (order by e.duration_ms))::numeric)::bigint as p95_mttr_ms,
        min(e.duration_ms)::bigint as min_mttr_ms,
        max(e.duration_ms)::bigint as max_mttr_ms,
        (select oi.open_count from open_incidents oi) as open_count
    from eligible e;
end;
$$;

-- 6. Defense-in-depth privilege hardening (Surface 2: service_role only for RPC;
--    trigger functions require no direct EXECUTE grant by any API role).
revoke all on function
    public.ops_event_resolutions_immutable_guard(),
    public.ops_events_init_cycle_before_insert(),
    public.ops_events_track_lifecycle_before_update(),
    public.ops_events_record_resolution_after_write()
    from public, anon, authenticated, service_role;

revoke all on function
    public.get_ops_events_mttr(timestamptz, timestamptz, text, text)
    from public, anon, authenticated;

grant execute on function
    public.get_ops_events_mttr(timestamptz, timestamptz, text, text)
    to service_role;

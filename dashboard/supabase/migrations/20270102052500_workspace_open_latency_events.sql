-- workspace_open_latency_events — append-only correlated latency spans across
-- workspace readiness, wake, broker handshakes, and chat_alive confirmation (#2043).
--
-- Every span carries a per-attempt UUID open_id so infrastructure handoff
-- (container_ready) and app-layer open stages (app_ready, wake_*, broker_*,
-- readiness_probe, chat_alive) stitch end to end without double-counting.
--
-- Operational timings and closed enums only — never user PII, emails, tokens,
-- cookies, URLs, or prompt content. Service role only; RLS enabled with zero
-- client policies.

set local lock_timeout = '2s';

create table if not exists public.workspace_open_latency_events (
  id            bigserial primary key,
  open_id       uuid        not null,
  resource_kind text        not null check (resource_kind in ('hivra_agent', 'hermes_instance')),
  resource_id   uuid        not null,
  stage         text        not null check (stage in (
    'container_ready',
    'app_ready',
    'wake_agent',
    'wake_instance',
    'wake_ingress_request',
    'wake_ingress_report',
    'broker_issue',
    'broker_exchange',
    'broker_authorize',
    'readiness_probe',
    'chat_alive'
  )),
  outcome       text        not null check (outcome in (
    'ok',
    'waking',
    'cold',
    'deferred',
    'denied',
    'unavailable',
    'error'
  )),
  duration_ms   integer     not null check (duration_ms >= 0 and duration_ms <= 86400000),
  source        text        not null check (char_length(btrim(source)) between 1 and 64 and source = btrim(source)),
  runtime       text        check (runtime is null or (char_length(btrim(runtime)) between 1 and 64 and runtime = btrim(runtime))),
  detail        jsonb       not null default '{}'::jsonb check (
    jsonb_typeof(detail) = 'object' and octet_length(detail::text) <= 2048
  ),
  created_at    timestamptz not null default now()
);

create index if not exists workspace_open_latency_events_open_id_idx
  on public.workspace_open_latency_events using btree (open_id, created_at asc);

create index if not exists workspace_open_latency_events_stage_created_idx
  on public.workspace_open_latency_events using btree (stage, created_at desc);

create index if not exists workspace_open_latency_events_resource_created_idx
  on public.workspace_open_latency_events using btree (resource_id, created_at desc);

create index if not exists workspace_open_latency_events_created_at_idx
  on public.workspace_open_latency_events using btree (created_at desc);

alter table public.workspace_open_latency_events enable row level security;
-- No policies on purpose: only service_role (which bypasses RLS) reads, writes, or prunes.
revoke all on public.workspace_open_latency_events from public, anon, authenticated;
revoke all on sequence public.workspace_open_latency_events_id_seq from public, anon, authenticated;
grant select, insert, delete on public.workspace_open_latency_events to service_role;
grant usage, select on sequence public.workspace_open_latency_events_id_seq to service_role;

comment on table public.workspace_open_latency_events is
  'Append-only correlated workspace open/readiness latency spans keyed by open_id. Timings and closed enums only; never PII or secrets.';
comment on column public.workspace_open_latency_events.open_id is
  'Per-attempt UUID correlating container_ready, app_ready, wake, broker, readiness_probe, and chat_alive spans. Guest broker_exchange spans stitch to browser broker_issue via detail->>''session_id'' when x-hivra-open-id is not forwarded across the guest handoff.';
comment on column public.workspace_open_latency_events.duration_ms is
  'Measured duration of this stage in milliseconds (clamped to [0, 86400000]).';
comment on column public.workspace_open_latency_events.detail is
  'Bounded (<= 2048 bytes) flat numeric/boolean/short-enum span metadata. Never tokens, cookies, emails, URLs, or content.';

-- Bounded 30-day retention pruner for workspace_open_latency_events.
-- Runs in bounded batches under a 2s lock_timeout so retention never blocks writers.
create or replace function public.prune_workspace_open_latency_events(
  p_retention_days integer default 30,
  p_limit integer default 5000
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_days integer := greatest(1, least(365, coalesce(p_retention_days, 30)));
  v_limit integer := greatest(1, least(50000, coalesce(p_limit, 5000)));
  v_deleted integer := 0;
begin
  set local lock_timeout = '2s';

  with doomed as (
    select id
      from public.workspace_open_latency_events
     where created_at < now() - make_interval(days => v_days)
     order by created_at asc
     limit v_limit
  ),
  removed as (
    delete from public.workspace_open_latency_events e
     using doomed d
     where e.id = d.id
    returning 1
  )
  select count(*)::integer into v_deleted from removed;

  return v_deleted;
end;
$$;

revoke all on function public.prune_workspace_open_latency_events(integer, integer) from public, anon, authenticated;
grant execute on function public.prune_workspace_open_latency_events(integer, integer) to service_role;

-- Atomic provision-stage payload merger for concurrent/out-of-order host callbacks.
-- Guards active provision lifecycle (status in ('provisioning', 'starting') and
-- operation_kind = 'provision'), stamps v_now_iso strictly after acquiring FOR UPDATE,
-- preserves container_ready_at once stamped, and returns only operation_payload
-- (never sensitive columns like api_token or llm_api_key_encrypted).
create or replace function public.record_hivra_provision_stage(
  p_agent_id uuid,
  p_operation_id uuid,
  p_stage text,
  p_stage_label text,
  p_mark_container_ready boolean default false
)
returns table (
  operation_payload jsonb,
  container_ready_newly_marked boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.hivra_agents%rowtype;
  v_stage text := btrim(coalesce(p_stage, ''));
  v_stage_label text := btrim(coalesce(p_stage_label, ''));
  v_now_iso text;
  v_existing_payload jsonb;
  v_had_container_ready boolean;
  v_newly_marked boolean;
  v_patch jsonb;
  v_next_payload jsonb;
begin
  if p_agent_id is null
     or p_operation_id is null
     or char_length(v_stage) not between 1 and 64
     or char_length(v_stage_label) not between 1 and 128 then
    return;
  end if;

  set local lock_timeout = '2s';

  select * into v_existing
    from public.hivra_agents
   where id = p_agent_id
     and operation_id = p_operation_id
     and status in ('provisioning', 'starting')
     and operation_kind = 'provision'
   for update;

  if not found then
    return;
  end if;

  v_now_iso := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

  v_existing_payload := case
    when v_existing.operation_payload is not null and jsonb_typeof(v_existing.operation_payload) = 'object'
      then v_existing.operation_payload
    else '{}'::jsonb
  end;

  v_had_container_ready := coalesce(jsonb_typeof(v_existing_payload -> 'container_ready_at') = 'string', false);
  v_newly_marked := coalesce(p_mark_container_ready, false) and not v_had_container_ready;

  v_patch := jsonb_build_object(
    'stage', v_stage,
    'stage_label', v_stage_label,
    'stage_updated_at', v_now_iso
  );

  if v_newly_marked then
    v_patch := v_patch || jsonb_build_object('container_ready_at', v_now_iso);
  end if;

  update public.hivra_agents
     set operation_payload = v_existing_payload || v_patch
   where id = p_agent_id
     and operation_id = p_operation_id
     and status in ('provisioning', 'starting')
     and operation_kind = 'provision'
   returning public.hivra_agents.operation_payload into v_next_payload;

  if found then
    operation_payload := v_next_payload;
    container_ready_newly_marked := v_newly_marked;
    return next;
  end if;
end;
$$;

revoke all on function public.record_hivra_provision_stage(uuid, uuid, text, text, boolean) from public, anon, authenticated;
grant execute on function public.record_hivra_provision_stage(uuid, uuid, text, text, boolean) to service_role;

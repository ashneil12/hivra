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
  source        text        not null check (char_length(btrim(source)) between 1 and 64),
  runtime       text        check (runtime is null or char_length(btrim(runtime)) between 1 and 64),
  detail        jsonb       not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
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
  'Per-attempt UUID correlating container_ready, app_ready, wake, broker, readiness_probe, and chat_alive spans.';
comment on column public.workspace_open_latency_events.duration_ms is
  'Measured duration of this stage in milliseconds (clamped to [0, 86400000]).';
comment on column public.workspace_open_latency_events.detail is
  'Bounded flat numeric/boolean/short-enum span metadata. Never tokens, cookies, emails, URLs, or content.';

-- Atomic provision-stage payload merger for concurrent/out-of-order host callbacks.
-- Preserves container_ready_at once stamped and reports whether this call won the
-- NULL -> timestamp transition so container_ready is emitted at most once per operation.
create or replace function public.record_hivra_provision_stage(
  p_agent_id uuid,
  p_operation_id uuid,
  p_stage text,
  p_stage_label text,
  p_mark_container_ready boolean default false
)
returns table (
  agent_row jsonb,
  container_ready_newly_marked boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.hivra_agents%rowtype;
  v_now_iso text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_existing_payload jsonb;
  v_had_container_ready boolean;
  v_newly_marked boolean;
  v_patch jsonb;
  v_updated public.hivra_agents%rowtype;
begin
  if p_agent_id is null or p_operation_id is null or p_stage is null or p_stage_label is null then
    return;
  end if;

  select * into v_existing
    from public.hivra_agents
   where id = p_agent_id
     and operation_id = p_operation_id
   for update;

  if not found then
    return;
  end if;

  v_existing_payload := case
    when v_existing.operation_payload is not null and jsonb_typeof(v_existing.operation_payload) = 'object'
      then v_existing.operation_payload
    else '{}'::jsonb
  end;

  v_had_container_ready := coalesce(jsonb_typeof(v_existing_payload -> 'container_ready_at') = 'string', false);
  v_newly_marked := coalesce(p_mark_container_ready, false) and not v_had_container_ready;

  v_patch := jsonb_build_object(
    'stage', p_stage,
    'stage_label', p_stage_label,
    'stage_updated_at', v_now_iso
  );

  if v_newly_marked then
    v_patch := v_patch || jsonb_build_object('container_ready_at', v_now_iso);
  end if;

  update public.hivra_agents
     set operation_payload = v_existing_payload || v_patch
   where id = p_agent_id
     and operation_id = p_operation_id
   returning * into v_updated;

  if found then
    agent_row := to_jsonb(v_updated);
    container_ready_newly_marked := v_newly_marked;
    return next;
  end if;
end;
$$;

revoke all on function public.record_hivra_provision_stage(uuid, uuid, text, text, boolean) from public, anon, authenticated;
grant execute on function public.record_hivra_provision_stage(uuid, uuid, text, text, boolean) to service_role;

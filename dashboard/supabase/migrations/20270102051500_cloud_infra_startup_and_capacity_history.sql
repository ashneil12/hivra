-- Cloud Infra Tracking & Telemetry Fixes (Slice 1a — #2048):
--   1. public.proxmox_host_capacity_history:
--      Hourly peak capacity & kernel pressure history per Proxmox host
--      (replaces single-row overwrites on proxmox_hosts.capacity_reading for
--      7-day/30-day trend analysis, storing both raw monotonic /proc/vmstat
--      counters and reboot-safe accumulated non-negative interval deltas).
--   2. public.sandbox_startup_events:
--      Append-only container/VM startup telemetry keyed by open_id (UUID) at
--      boot_stage = 'container_ready' (exact handoff boundary to #2043 Stream 1a),
--      covering both gVisor sandboxes and Proxmox KVM wakes with replay-safe
--      idempotency deduplication.
--   3. Bounded 90-day retention prune RPCs + service_role-only RLS & privileges.
--
-- Additive and idempotent.

set local lock_timeout = '2s';

-- 1. public.proxmox_host_capacity_history -------------------------------------

create table if not exists public.proxmox_host_capacity_history (
  host_id                     text        not null check (char_length(trim(host_id)) between 1 and 128),
  bucket_hour                 timestamptz not null check (
    bucket_hour = (date_trunc('hour', bucket_hour at time zone 'UTC') at time zone 'UTC')
  ),
  recorded_at                 timestamptz not null default now(),
  sample_count                integer     not null default 1 check (sample_count >= 1),
  worst_level                 text        not null check (worst_level in ('ok', 'warn', 'critical')),
  can_admit_standard          boolean     not null,
  mem_total_mb                integer     not null check (mem_total_mb > 0),
  min_mem_available_mb        integer     not null check (min_mem_available_mb >= 0),
  peak_ram_used_pct           numeric(5,2) not null check (peak_ram_used_pct >= 0 and peak_ram_used_pct <= 100),
  peak_oversubscription_ratio numeric(6,2) not null check (peak_oversubscription_ratio >= 0),
  physical_cores              integer     check (physical_cores is null or physical_cores > 0),
  peak_active_vcpu_load       numeric(8,2) check (peak_active_vcpu_load is null or peak_active_vcpu_load >= 0),
  peak_cpu_load_pct           numeric(6,2) check (peak_cpu_load_pct is null or peak_cpu_load_pct >= 0),
  pool_name                   text        check (pool_name is null or char_length(pool_name) <= 128),
  pool_size_mb                integer     check (pool_size_mb is null or pool_size_mb > 0),
  peak_pool_data_used_pct     numeric(5,2) check (
    peak_pool_data_used_pct is null
    or (peak_pool_data_used_pct >= 0 and peak_pool_data_used_pct <= 100)
  ),
  peak_pool_metadata_used_pct numeric(5,2) check (
    peak_pool_metadata_used_pct is null
    or (peak_pool_metadata_used_pct >= 0 and peak_pool_metadata_used_pct <= 100)
  ),
  peak_mem_psi_some_avg10     numeric(5,2) check (
    peak_mem_psi_some_avg10 is null
    or (peak_mem_psi_some_avg10 >= 0 and peak_mem_psi_some_avg10 <= 100)
  ),
  peak_mem_psi_full_avg10     numeric(5,2) check (
    peak_mem_psi_full_avg10 is null
    or (peak_mem_psi_full_avg10 >= 0 and peak_mem_psi_full_avg10 <= 100)
  ),
  vmstat_oom_kills_raw        bigint      check (vmstat_oom_kills_raw is null or vmstat_oom_kills_raw >= 0),
  vmstat_swap_out_pages_raw   bigint      check (vmstat_swap_out_pages_raw is null or vmstat_swap_out_pages_raw >= 0),
  oom_kills_delta             bigint      not null default 0 check (oom_kills_delta >= 0),
  swap_out_pages_delta        bigint      not null default 0 check (swap_out_pages_delta >= 0),
  peak_running_vms            integer     check (peak_running_vms is null or peak_running_vms >= 0),
  peak_paused_vms             integer     check (peak_paused_vms is null or peak_paused_vms >= 0),
  peak_stopped_vms            integer     check (peak_stopped_vms is null or peak_stopped_vms >= 0),
  peak_agents_total           integer     not null default 0 check (peak_agents_total >= 0),
  peak_committed_ram_mb       integer     not null default 0 check (peak_committed_ram_mb >= 0),
  created_at                  timestamptz not null default now(),
  primary key (host_id, bucket_hour)
);

create index if not exists proxmox_host_capacity_history_host_recorded_idx
  on public.proxmox_host_capacity_history (host_id, recorded_at desc);

create index if not exists proxmox_host_capacity_history_bucket_hour_idx
  on public.proxmox_host_capacity_history (bucket_hour desc);

alter table public.proxmox_host_capacity_history enable row level security;
revoke all on table public.proxmox_host_capacity_history from public, anon, authenticated;
grant all on table public.proxmox_host_capacity_history to service_role;

comment on table public.proxmox_host_capacity_history is
  'Hourly peak Proxmox host capacity, thin-pool headroom, and reboot-safe /proc/vmstat kernel pressure history. Service role only; 90-day retention.';

create or replace function public.record_proxmox_host_capacity_sample(
  p_host_id                     text,
  p_recorded_at                 timestamptz,
  p_level                       text,
  p_can_admit_standard          boolean,
  p_mem_total_mb                integer,
  p_mem_available_mb            integer,
  p_oversubscription_ratio      numeric,
  p_physical_cores              integer     default null,
  p_active_vcpu_load            numeric     default null,
  p_pool_name                   text        default null,
  p_pool_size_mb                integer     default null,
  p_pool_data_used_pct          numeric     default null,
  p_pool_metadata_used_pct      numeric     default null,
  p_mem_psi_some_avg10          numeric     default null,
  p_mem_psi_full_avg10          numeric     default null,
  p_vmstat_oom_kills_raw        bigint      default null,
  p_vmstat_swap_out_pages_raw   bigint      default null,
  p_oom_kills_delta             bigint      default 0,
  p_swap_out_pages_delta        bigint      default 0,
  p_running_vms                 integer     default null,
  p_paused_vms                  integer     default null,
  p_stopped_vms                 integer     default null,
  p_agents_total                integer     default 0,
  p_committed_ram_mb            integer     default 0
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_host_id       text;
  v_recorded_at   timestamptz;
  v_bucket_hour   timestamptz;
  v_ram_used_pct  numeric(5,2);
  v_cpu_load_pct  numeric(6,2);
  v_pool_name     text;
  v_oom_raw       bigint;
  v_swap_raw      bigint;
  v_prev_oom_raw  bigint;
  v_prev_swap_raw bigint;
  v_oom_delta     bigint;
  v_swap_delta    bigint;
begin
  v_host_id := nullif(left(lower(trim(coalesce(p_host_id, ''))), 128), '');
  if v_host_id is null then
    raise exception 'host_id must be non-empty' using errcode = '22023';
  end if;
  if p_level is null or p_level not in ('ok', 'warn', 'critical') then
    raise exception 'invalid capacity level' using errcode = '22023';
  end if;
  if p_mem_total_mb is null or p_mem_total_mb <= 0 then
    raise exception 'mem_total_mb must be positive' using errcode = '22023';
  end if;
  if p_mem_available_mb is null or p_mem_available_mb < 0 then
    raise exception 'mem_available_mb must be non-negative' using errcode = '22023';
  end if;

  v_recorded_at := coalesce(p_recorded_at, now());
  v_bucket_hour := date_trunc('hour', v_recorded_at at time zone 'UTC') at time zone 'UTC';
  v_ram_used_pct := least(
    100.00::numeric,
    greatest(
      0.00::numeric,
      round(
        ((p_mem_total_mb - least(p_mem_available_mb, p_mem_total_mb))::numeric / p_mem_total_mb::numeric) * 100.0,
        2
      )
    )
  );
  v_cpu_load_pct := case
    when p_physical_cores is not null and p_physical_cores > 0 and p_active_vcpu_load is not null
      then least(
        9999.99::numeric,
        round((greatest(p_active_vcpu_load, 0)::numeric / p_physical_cores::numeric) * 100.0, 2)
      )
    else null
  end;
  v_pool_name := nullif(left(trim(coalesce(p_pool_name, '')), 128), '');
  v_oom_raw := case
    when p_vmstat_oom_kills_raw is not null and p_vmstat_oom_kills_raw >= 0 then p_vmstat_oom_kills_raw
    else null
  end;
  v_swap_raw := case
    when p_vmstat_swap_out_pages_raw is not null and p_vmstat_swap_out_pages_raw >= 0 then p_vmstat_swap_out_pages_raw
    else null
  end;

  -- Derive initial hour-boundary deltas from the latest prior bucket's persisted
  -- monotonic raw counters (PK backward scan) so stale proxmox_hosts.capacity_reading,
  -- overlapping sweeps, >15m gaps, or out-of-order :05 -> :00 arrivals never
  -- double-count or drop kernel pressure deltas across hour rollovers.
  select h.vmstat_oom_kills_raw, h.vmstat_swap_out_pages_raw
    into v_prev_oom_raw, v_prev_swap_raw
    from public.proxmox_host_capacity_history h
   where h.host_id = v_host_id
     and h.bucket_hour < v_bucket_hour
     and (h.vmstat_oom_kills_raw is not null or h.vmstat_swap_out_pages_raw is not null)
   order by h.bucket_hour desc
   limit 1;

  v_oom_delta := case
    when v_oom_raw is not null and v_prev_oom_raw is not null then
      greatest(0::bigint, v_oom_raw - v_prev_oom_raw)
    else greatest(coalesce(p_oom_kills_delta, 0), 0)
  end;
  v_swap_delta := case
    when v_swap_raw is not null and v_prev_swap_raw is not null then
      greatest(0::bigint, v_swap_raw - v_prev_swap_raw)
    else greatest(coalesce(p_swap_out_pages_delta, 0), 0)
  end;

  insert into public.proxmox_host_capacity_history as h (
    host_id,
    bucket_hour,
    recorded_at,
    sample_count,
    worst_level,
    can_admit_standard,
    mem_total_mb,
    min_mem_available_mb,
    peak_ram_used_pct,
    peak_oversubscription_ratio,
    physical_cores,
    peak_active_vcpu_load,
    peak_cpu_load_pct,
    pool_name,
    pool_size_mb,
    peak_pool_data_used_pct,
    peak_pool_metadata_used_pct,
    peak_mem_psi_some_avg10,
    peak_mem_psi_full_avg10,
    vmstat_oom_kills_raw,
    vmstat_swap_out_pages_raw,
    oom_kills_delta,
    swap_out_pages_delta,
    peak_running_vms,
    peak_paused_vms,
    peak_stopped_vms,
    peak_agents_total,
    peak_committed_ram_mb
  ) values (
    v_host_id,
    v_bucket_hour,
    v_recorded_at,
    1,
    p_level,
    coalesce(p_can_admit_standard, false),
    p_mem_total_mb,
    least(p_mem_available_mb, p_mem_total_mb),
    v_ram_used_pct,
    least(9999.99::numeric, round(greatest(coalesce(p_oversubscription_ratio, 0), 0)::numeric, 2)),
    case when p_physical_cores is not null and p_physical_cores > 0 then p_physical_cores else null end,
    case when p_active_vcpu_load is not null then least(999999.99::numeric, round(greatest(p_active_vcpu_load, 0)::numeric, 2)) else null end,
    v_cpu_load_pct,
    v_pool_name,
    case when p_pool_size_mb is not null and p_pool_size_mb > 0 then p_pool_size_mb else null end,
    case when p_pool_data_used_pct is not null then least(100.00::numeric, greatest(0.00::numeric, round(p_pool_data_used_pct::numeric, 2))) else null end,
    case when p_pool_metadata_used_pct is not null then least(100.00::numeric, greatest(0.00::numeric, round(p_pool_metadata_used_pct::numeric, 2))) else null end,
    case when p_mem_psi_some_avg10 is not null then least(100.00::numeric, greatest(0.00::numeric, round(p_mem_psi_some_avg10::numeric, 2))) else null end,
    case when p_mem_psi_full_avg10 is not null then least(100.00::numeric, greatest(0.00::numeric, round(p_mem_psi_full_avg10::numeric, 2))) else null end,
    v_oom_raw,
    v_swap_raw,
    v_oom_delta,
    v_swap_delta,
    case when p_running_vms is not null and p_running_vms >= 0 then p_running_vms else null end,
    case when p_paused_vms is not null and p_paused_vms >= 0 then p_paused_vms else null end,
    case when p_stopped_vms is not null and p_stopped_vms >= 0 then p_stopped_vms else null end,
    greatest(coalesce(p_agents_total, 0), 0),
    greatest(coalesce(p_committed_ram_mb, 0), 0)
  )
  on conflict (host_id, bucket_hour) do update set
    recorded_at = greatest(h.recorded_at, excluded.recorded_at),
    sample_count = case
      when excluded.recorded_at > h.recorded_at then h.sample_count + 1
      else h.sample_count
    end,
    worst_level = case
      when h.worst_level = 'critical' or excluded.worst_level = 'critical' then 'critical'
      when h.worst_level = 'warn' or excluded.worst_level = 'warn' then 'warn'
      else 'ok'
    end,
    can_admit_standard = h.can_admit_standard and excluded.can_admit_standard,
    mem_total_mb = greatest(h.mem_total_mb, excluded.mem_total_mb),
    min_mem_available_mb = least(h.min_mem_available_mb, excluded.min_mem_available_mb),
    peak_ram_used_pct = greatest(h.peak_ram_used_pct, excluded.peak_ram_used_pct),
    peak_oversubscription_ratio = greatest(h.peak_oversubscription_ratio, excluded.peak_oversubscription_ratio),
    physical_cores = case
      when excluded.recorded_at >= h.recorded_at and excluded.physical_cores is not null then excluded.physical_cores
      else coalesce(h.physical_cores, excluded.physical_cores)
    end,
    peak_active_vcpu_load = greatest(h.peak_active_vcpu_load, excluded.peak_active_vcpu_load),
    peak_cpu_load_pct = greatest(h.peak_cpu_load_pct, excluded.peak_cpu_load_pct),
    pool_name = case
      when excluded.recorded_at >= h.recorded_at and excluded.pool_name is not null then excluded.pool_name
      else coalesce(h.pool_name, excluded.pool_name)
    end,
    pool_size_mb = greatest(h.pool_size_mb, excluded.pool_size_mb),
    peak_pool_data_used_pct = greatest(h.peak_pool_data_used_pct, excluded.peak_pool_data_used_pct),
    peak_pool_metadata_used_pct = greatest(h.peak_pool_metadata_used_pct, excluded.peak_pool_metadata_used_pct),
    peak_mem_psi_some_avg10 = greatest(h.peak_mem_psi_some_avg10, excluded.peak_mem_psi_some_avg10),
    peak_mem_psi_full_avg10 = greatest(h.peak_mem_psi_full_avg10, excluded.peak_mem_psi_full_avg10),
    vmstat_oom_kills_raw = case
      when excluded.recorded_at >= h.recorded_at and excluded.vmstat_oom_kills_raw is not null then excluded.vmstat_oom_kills_raw
      else coalesce(h.vmstat_oom_kills_raw, excluded.vmstat_oom_kills_raw)
    end,
    vmstat_swap_out_pages_raw = case
      when excluded.recorded_at >= h.recorded_at and excluded.vmstat_swap_out_pages_raw is not null then excluded.vmstat_swap_out_pages_raw
      else coalesce(h.vmstat_swap_out_pages_raw, excluded.vmstat_swap_out_pages_raw)
    end,
    oom_kills_delta = case
      when excluded.recorded_at > h.recorded_at then
        h.oom_kills_delta + case
          when h.vmstat_oom_kills_raw is not null and excluded.vmstat_oom_kills_raw is not null then
            greatest(0::bigint, excluded.vmstat_oom_kills_raw - h.vmstat_oom_kills_raw)
          else excluded.oom_kills_delta
        end
      else h.oom_kills_delta
    end,
    swap_out_pages_delta = case
      when excluded.recorded_at > h.recorded_at then
        h.swap_out_pages_delta + case
          when h.vmstat_swap_out_pages_raw is not null and excluded.vmstat_swap_out_pages_raw is not null then
            greatest(0::bigint, excluded.vmstat_swap_out_pages_raw - h.vmstat_swap_out_pages_raw)
          else excluded.swap_out_pages_delta
        end
      else h.swap_out_pages_delta
    end,
    peak_running_vms = greatest(h.peak_running_vms, excluded.peak_running_vms),
    peak_paused_vms = greatest(h.peak_paused_vms, excluded.peak_paused_vms),
    peak_stopped_vms = greatest(h.peak_stopped_vms, excluded.peak_stopped_vms),
    peak_agents_total = greatest(h.peak_agents_total, excluded.peak_agents_total),
    peak_committed_ram_mb = greatest(h.peak_committed_ram_mb, excluded.peak_committed_ram_mb);

  return true;
end;
$$;

revoke all on function public.record_proxmox_host_capacity_sample(
  text, timestamptz, text, boolean, integer, integer, numeric,
  integer, numeric, text, integer, numeric, numeric, numeric, numeric,
  bigint, bigint, bigint, bigint, integer, integer, integer, integer, integer
) from public, anon, authenticated;

grant execute on function public.record_proxmox_host_capacity_sample(
  text, timestamptz, text, boolean, integer, integer, numeric,
  integer, numeric, text, integer, numeric, numeric, numeric, numeric,
  bigint, bigint, bigint, bigint, integer, integer, integer, integer, integer
) to service_role;

create or replace function public.prune_proxmox_host_capacity_history(
  p_retention_days integer default 90,
  p_limit          integer default 5000
)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_deleted bigint := 0;
begin
  if p_retention_days is null or p_retention_days < 1 or p_retention_days > 3650 then
    raise exception 'retention_days must be between 1 and 3650' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50000 then
    raise exception 'limit must be between 1 and 50000' using errcode = '22023';
  end if;

  set local lock_timeout = '2s';

  with doomed as (
    select ctid
      from public.proxmox_host_capacity_history
     where bucket_hour < (now() - make_interval(days => p_retention_days))
     order by bucket_hour asc
     limit p_limit
  )
  delete from public.proxmox_host_capacity_history h
   using doomed d
   where h.ctid = d.ctid;

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.prune_proxmox_host_capacity_history(integer, integer) from public, anon, authenticated;
grant execute on function public.prune_proxmox_host_capacity_history(integer, integer) to service_role;

-- 2. public.sandbox_startup_events --------------------------------------------

create table if not exists public.sandbox_startup_events (
  id              bigserial   primary key,
  open_id         uuid        not null,
  agent_id        uuid,
  sandbox_id      uuid,
  host_id         text        check (host_id is null or host_id ~ '^[a-z0-9][a-z0-9._-]{0,127}$'),
  runtime_kind    text        not null check (runtime_kind in ('gvisor', 'kvm')),
  trigger_kind    text        not null check (trigger_kind in ('create', 'start', 'wake')),
  boot_stage      text        not null default 'container_ready' check (boot_stage in ('container_ready')),
  outcome         text        not null check (outcome in ('ready', 'failed', 'timeout')),
  boot_ms         integer     check (boot_ms is null or (boot_ms >= 0 and boot_ms <= 3600000)),
  warm_pool_hit   boolean     not null default false,
  error_code      text        check (error_code is null or error_code ~ '^[a-z0-9][a-z0-9_-]{0,127}$'),
  idempotency_key text        check (
    idempotency_key is null
    or (char_length(idempotency_key) between 1 and 256 and idempotency_key ~ '^[A-Za-z0-9:._-]+$')
  ),
  recorded_at     timestamptz not null default now(),
  constraint sandbox_startup_events_subject_check check (agent_id is not null or sandbox_id is not null),
  constraint sandbox_startup_events_ready_error_check check (outcome <> 'ready' or error_code is null)
);

create unique index if not exists sandbox_startup_events_idempotency_key_uidx
  on public.sandbox_startup_events (idempotency_key)
  where idempotency_key is not null;

create index if not exists sandbox_startup_events_open_id_idx
  on public.sandbox_startup_events (open_id);

create index if not exists sandbox_startup_events_runtime_recorded_idx
  on public.sandbox_startup_events (runtime_kind, recorded_at desc);

create index if not exists sandbox_startup_events_host_recorded_idx
  on public.sandbox_startup_events (host_id, recorded_at desc)
  where host_id is not null;

create index if not exists sandbox_startup_events_agent_recorded_idx
  on public.sandbox_startup_events (agent_id, recorded_at desc)
  where agent_id is not null;

create index if not exists sandbox_startup_events_recorded_at_idx
  on public.sandbox_startup_events (recorded_at desc);

alter table public.sandbox_startup_events enable row level security;
revoke all on table public.sandbox_startup_events from public, anon, authenticated;
grant all on table public.sandbox_startup_events to service_role;
revoke all on sequence public.sandbox_startup_events_id_seq from public, anon, authenticated;
grant usage, select on sequence public.sandbox_startup_events_id_seq to service_role;

comment on table public.sandbox_startup_events is
  'Append-only gVisor sandbox and Proxmox KVM startup telemetry keyed by open_id at boot_stage = container_ready. Service role only; zero PII or secrets; 90-day retention.';

create or replace function public.record_sandbox_startup_event(
  p_open_id         uuid        default null,
  p_agent_id        uuid        default null,
  p_sandbox_id      uuid        default null,
  p_host_id         text        default null,
  p_runtime_kind    text        default null,
  p_trigger_kind    text        default null,
  p_boot_stage      text        default 'container_ready',
  p_outcome         text        default null,
  p_boot_ms         integer     default null,
  p_warm_pool_hit   boolean     default false,
  p_error_code      text        default null,
  p_idempotency_key text        default null,
  p_recorded_at     timestamptz default null
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_open_id         uuid;
  v_host_id         text;
  v_error_code      text;
  v_idempotency_key text;
  v_inserted        integer := 0;
begin
  if p_agent_id is null and p_sandbox_id is null then
    raise exception 'agent_id or sandbox_id is required' using errcode = '22023';
  end if;

  v_open_id := coalesce(p_open_id, gen_random_uuid());
  v_host_id := nullif(lower(trim(coalesce(p_host_id, ''))), '');
  if v_host_id is not null and (
    v_host_id = '__hivra_self_managed_no_ambient_authority__'
    or v_host_id = '__hivra_managed_gvisor_no_ambient_authority__'
    or v_host_id !~ '^[a-z0-9][a-z0-9._-]{0,127}$'
  ) then
    v_host_id := null;
  end if;
  if p_outcome = 'ready' then
    v_error_code := null;
  else
    v_error_code := nullif(lower(trim(coalesce(p_error_code, ''))), '');
    if v_error_code is not null and v_error_code !~ '^[a-z0-9][a-z0-9_-]{0,127}$' then
      v_error_code := 'unclassified_error';
    end if;
  end if;
  v_idempotency_key := nullif(left(trim(coalesce(p_idempotency_key, '')), 256), '');
  if v_idempotency_key is not null and v_idempotency_key !~ '^[A-Za-z0-9:._-]+$' then
    raise exception 'invalid idempotency_key format' using errcode = '22023';
  end if;

  insert into public.sandbox_startup_events (
    open_id,
    agent_id,
    sandbox_id,
    host_id,
    runtime_kind,
    trigger_kind,
    boot_stage,
    outcome,
    boot_ms,
    warm_pool_hit,
    error_code,
    idempotency_key,
    recorded_at
  ) values (
    v_open_id,
    p_agent_id,
    p_sandbox_id,
    v_host_id,
    p_runtime_kind,
    p_trigger_kind,
    coalesce(p_boot_stage, 'container_ready'),
    p_outcome,
    p_boot_ms,
    coalesce(p_warm_pool_hit, false),
    v_error_code,
    v_idempotency_key,
    coalesce(p_recorded_at, now())
  )
  on conflict (idempotency_key) where idempotency_key is not null do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted > 0;
end;
$$;

revoke all on function public.record_sandbox_startup_event(
  uuid, uuid, uuid, text, text, text, text, text, integer, boolean, text, text, timestamptz
) from public, anon, authenticated;

grant execute on function public.record_sandbox_startup_event(
  uuid, uuid, uuid, text, text, text, text, text, integer, boolean, text, text, timestamptz
) to service_role;

create or replace function public.prune_sandbox_startup_events(
  p_retention_days integer default 90,
  p_limit          integer default 5000
)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_deleted bigint := 0;
begin
  if p_retention_days is null or p_retention_days < 1 or p_retention_days > 3650 then
    raise exception 'retention_days must be between 1 and 3650' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50000 then
    raise exception 'limit must be between 1 and 50000' using errcode = '22023';
  end if;

  set local lock_timeout = '2s';

  with doomed as (
    select id
      from public.sandbox_startup_events
     where recorded_at < (now() - make_interval(days => p_retention_days))
     order by recorded_at asc, id asc
     limit p_limit
  )
  delete from public.sandbox_startup_events e
   using doomed d
   where e.id = d.id;

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.prune_sandbox_startup_events(integer, integer) from public, anon, authenticated;
grant execute on function public.prune_sandbox_startup_events(integer, integer) to service_role;

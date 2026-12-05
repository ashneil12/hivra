-- Self-hosted panel update queue and scheduled backup configuration.
-- Allows the web UI to request an update without mounting docker.sock; a host
-- cron running hivra-panel updater claims and applies requested updates.

create table if not exists public.self_host_panel_updates (
  id uuid primary key default gen_random_uuid(),
  from_version text not null,
  target_version text not null,
  status text not null check (status in ('requested', 'running', 'succeeded', 'failed')),
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  error_message text
);

create index if not exists idx_self_host_panel_updates_status_requested
  on public.self_host_panel_updates (status, requested_at desc);

create unique index if not exists idx_self_host_panel_updates_single_active
  on public.self_host_panel_updates ((true))
  where status in ('requested', 'running');

alter table public.self_host_panel_updates enable row level security;

revoke all on table public.self_host_panel_updates from anon, authenticated;
grant all on table public.self_host_panel_updates to service_role;

comment on table public.self_host_panel_updates is
  'Lock-guarded self-host panel update queue claimed by host cron hivra-panel updater. service_role only.';

alter table public.self_host_operator_settings
  add column if not exists backup_schedule jsonb not null default '{"frequency":"daily","time":"03:17","weekday":null,"keep":14}'::jsonb;

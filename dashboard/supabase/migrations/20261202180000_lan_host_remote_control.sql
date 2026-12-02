-- Remote control queue & per-host customization settings for Home & Spare-Laptop Host Nodes.
-- Outbound-only HTTPS pull model: hosts poll for queued owner commands and post results back
-- using their scoped hvn_... bearer token. Zero inbound router ports required.
-- Service-role only.

alter table public.hivra_host_nodes
  add column if not exists settings jsonb not null default
    '{"lidClosedAwake":true,"allowRemoteCommands":true,"allowScreenStream":true,"allowAgents":true,"lanDiscoverable":true}'::jsonb;

create table if not exists public.hivra_host_commands (
  id uuid primary key default gen_random_uuid(),
  host_node_id uuid not null references public.hivra_host_nodes(id) on delete cascade,
  user_id text not null,
  kind text not null check (kind in ('shell', 'screenshot', 'input', 'desktop_stream_info', 'power')),
  command text not null default '',
  cwd text,
  timeout_seconds integer not null default 60 check (timeout_seconds between 5 and 300),
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed', 'timed_out', 'cancelled')),
  exit_code integer,
  stdout text not null default '',
  stderr text not null default '',
  result_json jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz
);

create index if not exists idx_hivra_host_commands_poll
  on public.hivra_host_commands (host_node_id, status, created_at asc);

create index if not exists idx_hivra_host_commands_owner_history
  on public.hivra_host_commands (user_id, host_node_id, created_at desc);

alter table public.hivra_host_commands enable row level security;

revoke all on table public.hivra_host_commands from public, anon, authenticated;
grant all on table public.hivra_host_commands to service_role;

comment on table public.hivra_host_commands is
  'Owner-queued remote terminal, screenshot, input, and desktop-streaming commands for paired Home & Spare-Laptop Host Nodes. Service-role access only.';

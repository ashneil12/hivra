-- Paired Home & Spare-Laptop Host Nodes (LAN auto-discovery + heartbeat registry).
-- Service-role only; each owner accesses only their own rows via authenticated API routes.

create table if not exists public.hivra_host_nodes (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  node_id text not null,
  name text not null,
  hostname text not null,
  platform text not null check (platform in ('windows', 'darwin', 'linux')),
  arch text not null default 'x64',
  lan_addresses jsonb not null default '[]'::jsonb,
  daemon_port integer not null default 41235 check (daemon_port between 1 and 65535),
  ssh_port integer not null default 22 check (ssh_port between 1 and 65535),
  ssh_host_fingerprint_sha256 text,
  capabilities jsonb not null default '{}'::jsonb,
  heartbeat_token_hash text not null,
  status text not null default 'online' check (status in ('online', 'offline', 'revoked')),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, node_id)
);

create index if not exists idx_hivra_host_nodes_user_id
  on public.hivra_host_nodes (user_id, last_seen_at desc);

create unique index if not exists idx_hivra_host_nodes_heartbeat_token_hash
  on public.hivra_host_nodes (heartbeat_token_hash);

alter table public.hivra_host_nodes enable row level security;

revoke all on table public.hivra_host_nodes from public, anon, authenticated;
grant all on table public.hivra_host_nodes to service_role;

comment on table public.hivra_host_nodes is
  'Paired Home & Spare-Laptop Host Nodes discovered on the LAN or joined via Hivra CLI/Desktop. Service-role access only.';

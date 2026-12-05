-- Wave 2: Self-host passkeys, JIT SSH access, host policies, command approvals,
-- fix proposals, spend circuit breakers, external secret vaults, and daemon mTLS certs.

create table if not exists public.self_host_passkeys (
  id uuid primary key default gen_random_uuid(),
  operator_id text not null,
  credential_id text not null unique,
  public_key_spki_b64 text not null,
  algorithm integer not null default -7,
  sign_count bigint not null default 0,
  label text not null default 'Passkey',
  transports text[] not null default '{}',
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index if not exists idx_self_host_passkeys_operator on public.self_host_passkeys (operator_id);
alter table public.self_host_passkeys enable row level security;
revoke all on public.self_host_passkeys from public, anon, authenticated;
grant select, insert, update, delete on public.self_host_passkeys to service_role;

create table if not exists public.host_ssh_access_grants (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  host_node_id text not null,
  login_user text not null,
  key_type text not null,
  public_key text not null,
  fingerprint text not null,
  comment text,
  status text not null default 'active',
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_host_ssh_grants_user_host on public.host_ssh_access_grants (user_id, host_node_id, status);
create index if not exists idx_host_ssh_grants_expires on public.host_ssh_access_grants (expires_at) where status = 'active';
alter table public.host_ssh_access_grants enable row level security;
revoke all on public.host_ssh_access_grants from public, anon, authenticated;
grant select, insert, update, delete on public.host_ssh_access_grants to service_role;

create table if not exists public.host_policies (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  name text not null,
  is_default boolean not null default false,
  position integer not null default 100,
  match_rules jsonb not null default '[]'::jsonb,
  settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_host_policies_user_pos on public.host_policies (user_id, position);
alter table public.host_policies enable row level security;
revoke all on public.host_policies from public, anon, authenticated;
grant select, insert, update, delete on public.host_policies to service_role;

create table if not exists public.host_command_approvals (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  host_node_id text not null,
  command text not null,
  cwd text,
  risk_level text not null,
  risk_reasons jsonb not null default '[]'::jsonb,
  state text not null default 'held',
  snapshot_ref jsonb,
  decided_by text,
  decided_at timestamptz,
  mcp_call_id text,
  via text not null default 'web',
  created_at timestamptz not null default now()
);
create index if not exists idx_host_cmd_approvals_user_state on public.host_command_approvals (user_id, state, created_at desc);
alter table public.host_command_approvals enable row level security;
revoke all on public.host_command_approvals from public, anon, authenticated;
grant select, insert, update, delete on public.host_command_approvals to service_role;

create table if not exists public.agent_fix_proposals (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  host_node_id text not null,
  title text not null,
  cause text,
  explanation text,
  confidence text not null default 'low',
  evidence jsonb not null default '{}'::jsonb,
  actions jsonb not null default '[]'::jsonb,
  state text not null default 'needs_approval',
  results jsonb not null default '[]'::jsonb,
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists idx_agent_fix_proposals_user_state on public.agent_fix_proposals (user_id, state, created_at desc);
alter table public.agent_fix_proposals enable row level security;
revoke all on public.agent_fix_proposals from public, anon, authenticated;
grant select, insert, update, delete on public.agent_fix_proposals to service_role;

create table if not exists public.agent_spend_budgets (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  scope_type text not null,
  scope_id text not null,
  window_period text not null,
  max_usd numeric(12,4),
  max_tokens bigint,
  max_wall_seconds integer,
  used_usd numeric(12,4) not null default 0,
  used_tokens bigint not null default 0,
  used_wall_seconds integer not null default 0,
  halted_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (user_id, scope_type, scope_id, window_period)
);
alter table public.agent_spend_budgets enable row level security;
revoke all on public.agent_spend_budgets from public, anon, authenticated;
grant select, insert, update, delete on public.agent_spend_budgets to service_role;

create table if not exists public.external_secret_vaults (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  provider text not null default 'openbao',
  name text not null,
  base_url text not null,
  namespace text,
  auth_mount text not null default 'approle',
  kv_mount text not null default 'secret',
  encrypted_credentials text not null,
  status text not null default 'connected',
  last_verified_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_external_secret_vaults_user on public.external_secret_vaults (user_id);
alter table public.external_secret_vaults enable row level security;
revoke all on public.external_secret_vaults from public, anon, authenticated;
grant select, insert, update, delete on public.external_secret_vaults to service_role;

create table if not exists public.daemon_client_certificates (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  host_node_id text not null,
  serial_hex text not null unique,
  fingerprint_sha256 text not null,
  not_before timestamptz not null,
  not_after timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_daemon_client_certs_host on public.daemon_client_certificates (user_id, host_node_id);
alter table public.daemon_client_certificates enable row level security;
revoke all on public.daemon_client_certificates from public, anon, authenticated;
grant select, insert, update, delete on public.daemon_client_certificates to service_role;

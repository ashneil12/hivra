-- Personal CLI & Coding-Agent Hub tokens (hvu_...) plus short-lived PKCE browser login
-- and 1-click desktop deep-link exchange sessions (hvx_...).
-- Enables T3 Code, Claude Code, Codex, Cursor, Windsurf, Antigravity, and @hivra/cli
-- to authenticate cleanly against both Hivra Cloud and self-hosted Hivra hubs.
-- Service-role only; raw tokens and exchange codes are never stored (SHA-256 hash only).

create table if not exists public.hivra_cli_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  label text not null default 'Coding Agent',
  token_hash text not null unique,
  scopes text[] not null default array['hosts:read', 'hosts:write', 'computers:read', 'computers:exec']::text[],
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_hivra_cli_tokens_user_active
  on public.hivra_cli_tokens (user_id, created_at desc)
  where revoked_at is null;

alter table public.hivra_cli_tokens enable row level security;

revoke all on table public.hivra_cli_tokens from public, anon, authenticated;
grant all on table public.hivra_cli_tokens to service_role;

comment on table public.hivra_cli_tokens is
  'Scoped personal bearer tokens (hvu_...) for @hivra/cli and external coding-agent MCP integrations. Service-role access only.';

create table if not exists public.hivra_cli_auth_sessions (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('device', 'exchange')),
  user_code text,
  code_hash text not null unique,
  code_challenge text,
  label text not null default 'Coding Agent',
  user_id text,
  approved_at timestamptz,
  claimed_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_hivra_cli_auth_sessions_user_code
  on public.hivra_cli_auth_sessions (user_code)
  where user_code is not null and claimed_at is null;

create index if not exists idx_hivra_cli_auth_sessions_expires
  on public.hivra_cli_auth_sessions (expires_at)
  where claimed_at is null;

alter table public.hivra_cli_auth_sessions enable row level security;

revoke all on table public.hivra_cli_auth_sessions from public, anon, authenticated;
grant all on table public.hivra_cli_auth_sessions to service_role;

comment on table public.hivra_cli_auth_sessions is
  'Short-lived PKCE device-login and 1-click desktop deep-link exchange sessions for @hivra/cli and coding-agent installers. Service-role access only.';

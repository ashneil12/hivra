-- OAuth 2.1 dynamic client registration and single-use PKCE authorization codes
-- for remote Streamable HTTP MCP clients connecting to /api/mcp/hub.
-- Issued bearer tokens reuse public.hivra_cli_tokens (hvu_...); raw codes are never stored.

create table if not exists public.mcp_oauth_clients (
  client_id text primary key,
  client_name text not null,
  redirect_uris jsonb not null default '[]'::jsonb,
  created_ip_hash text,
  created_at timestamptz not null default now()
);

alter table public.mcp_oauth_clients enable row level security;

revoke all on table public.mcp_oauth_clients from public, anon, authenticated;
grant all on table public.mcp_oauth_clients to service_role;

comment on table public.mcp_oauth_clients is
  'RFC 7591 dynamically registered OAuth 2.1 clients for remote Hivra Hub MCP. Service-role access only.';

create table if not exists public.mcp_oauth_codes (
  code_hash text primary key,
  client_id text not null references public.mcp_oauth_clients(client_id) on delete cascade,
  user_id text not null,
  redirect_uri text not null,
  code_challenge text not null,
  scopes text[] not null default array['hub:read']::text[],
  expires_at timestamptz not null,
  consumed_at timestamptz,
  issued_token_id uuid,
  created_at timestamptz not null default now()
);

create index if not exists idx_mcp_oauth_codes_expires
  on public.mcp_oauth_codes (expires_at)
  where consumed_at is null;

alter table public.mcp_oauth_codes enable row level security;

revoke all on table public.mcp_oauth_codes from public, anon, authenticated;
grant all on table public.mcp_oauth_codes to service_role;

comment on table public.mcp_oauth_codes is
  'Single-use PKCE S256 authorization codes for remote Hivra Hub MCP OAuth 2.1. Service-role access only.';

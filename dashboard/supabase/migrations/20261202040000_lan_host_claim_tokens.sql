-- Single-use, short-lived HTTPS claim tokens for pairing Home & Spare-Laptop Host Nodes
-- into either Hivra Cloud or a self-hosted Hivra control plane without sending
-- long-lived host heartbeat tokens over local Wi-Fi HTTP.
-- Service-role only; raw hvc_... tokens are never stored (SHA-256 hash only).

create table if not exists public.hivra_host_claim_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  token_hash text not null unique,
  host_name text,
  expires_at timestamptz not null,
  used_at timestamptz,
  claimed_node_id text,
  created_at timestamptz not null default now()
);

create index if not exists idx_hivra_host_claim_tokens_user_id
  on public.hivra_host_claim_tokens (user_id, created_at desc);

create index if not exists idx_hivra_host_claim_tokens_active_expires
  on public.hivra_host_claim_tokens (expires_at)
  where used_at is null;

alter table public.hivra_host_claim_tokens enable row level security;

revoke all on table public.hivra_host_claim_tokens from public, anon, authenticated;
grant all on table public.hivra_host_claim_tokens to service_role;

comment on table public.hivra_host_claim_tokens is
  'Single-use, 5-minute HTTPS claim tokens for pairing spare-laptop Host Nodes. Service-role access only.';

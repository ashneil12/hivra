-- Default Encrypted Cloud Computers & Sandboxes (#1319 / C-139):
-- 1. public.hivra_instance_encryption_keys — per-instance LUKS2/dm-crypt envelope
--    key metadata, lockdown receipt, Tier 2 attestation quote, and crypto-shred
--    invariant (shredded_at IS NULL OR wrapped_dek IS NULL).
-- 2. public.hivra_break_glass_grants — owner-minted, short-lived (5m..4h), scoped
--    break-glass temporary access grants (hash-only token storage, multi-mode
--    auth proof across managed #1198 step-up, strict owner-key, and standalone
--    local_reauth, plus DB-enforced state-transition immutability).
-- 3. public.hivra_access_audit_chain — tamper-evident, guest-signed SHA-256
--    hash-chained access audit log with an append-only trigger (unconditional
--    UPDATE refusal + ad-hoc DELETE refusal) and a dedicated service_role
--    SECURITY INVOKER retention sweep RPC.
--
-- Service role only: RLS enabled with zero anon/authenticated/PUBLIC privileges.
-- Additive and idempotent.

set local lock_timeout = '5s';

-- ============================================================================
-- 1. Per-instance encryption envelope metadata & crypto-shred invariant
-- ============================================================================

create table if not exists public.hivra_instance_encryption_keys (
  instance_id            uuid        primary key references public.hivra_agents(id) on delete cascade,
  user_id                text        not null check (char_length(btrim(user_id)) > 0),
  encryption_tier        text        not null
                         check (encryption_tier in ('standard-encrypted', 'confidential-sev-snp', 'confidential-tdx')),
  storage_mode           text        not null default 'persistent'
                         check (storage_mode in ('persistent', 'ephemeral-shred')),
  kek_provider           text        not null
                         check (kek_provider in ('hivra-openbao', 'aws-kms', 'gcp-kms', 'customer-vault', 'ephemeral-none')),
  kek_ref                text        check (kek_ref is null or char_length(btrim(kek_ref)) between 1 and 512),
  wrapped_dek            text        check (wrapped_dek is null or char_length(btrim(wrapped_dek)) between 16 and 4096),
  luks_uuid              uuid,
  guest_pubkey_sha256    text        not null check (guest_pubkey_sha256 ~ '^[0-9a-f]{64}$'),
  owner_auth_pubkey      text        check (owner_auth_pubkey is null or char_length(btrim(owner_auth_pubkey)) between 32 and 1024),
  lockdown_receipt_json  jsonb       not null default '{}'::jsonb
                         check (jsonb_typeof(lockdown_receipt_json) = 'object'),
  lockdown_verified_at   timestamptz,
  attestation_quote_json jsonb
                         check (attestation_quote_json is null or jsonb_typeof(attestation_quote_json) = 'object'),
  shredded_at            timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint hivra_instance_encryption_keys_shred_clears_dek
    check (shredded_at is null or wrapped_dek is null),
  constraint hivra_instance_encryption_keys_ephemeral_no_dek
    check (
      storage_mode <> 'ephemeral-shred'
      or (kek_provider = 'ephemeral-none' and kek_ref is null and wrapped_dek is null)
    ),
  constraint hivra_instance_encryption_keys_persistent_requires_kms
    check (storage_mode <> 'persistent' or kek_provider <> 'ephemeral-none'),
  constraint hivra_instance_encryption_keys_confidential_attestation
    check (
      attestation_quote_json is null
      or encryption_tier in ('confidential-sev-snp', 'confidential-tdx')
    )
);

create index if not exists hivra_instance_encryption_keys_user_idx
  on public.hivra_instance_encryption_keys (user_id, created_at desc);

create index if not exists hivra_instance_encryption_keys_luks_uuid_idx
  on public.hivra_instance_encryption_keys (luks_uuid)
  where luks_uuid is not null;

alter table public.hivra_instance_encryption_keys enable row level security;
revoke all on table public.hivra_instance_encryption_keys from public, anon, authenticated;
grant all on table public.hivra_instance_encryption_keys to service_role;

comment on table public.hivra_instance_encryption_keys is
  'Per-instance LUKS2/dm-crypt envelope key metadata (ciphertext wrapped_dek only, never plaintext DEK), post-bootstrap lockdown receipt, optional Tier 2 attestation quote, and soft-delete crypto-shred state. Service role only.';

-- Atomically crypto-shred an instance's wrapped DEK on destroy/soft-delete.
create or replace function public.hivra_shred_instance_encryption_key(p_instance_id uuid)
returns table (instance_id uuid, shredded_at timestamptz)
language plpgsql
security invoker
set search_path = public
as $$
begin
  if p_instance_id is null then
    raise exception 'p_instance_id must not be null';
  end if;

  return query
  update public.hivra_instance_encryption_keys as k
     set wrapped_dek = null,
         kek_ref = null,
         shredded_at = coalesce(k.shredded_at, now()),
         updated_at = now()
   where k.instance_id = p_instance_id
   returning k.instance_id, k.shredded_at;
end;
$$;

revoke all on function public.hivra_shred_instance_encryption_key(uuid) from public, anon, authenticated;
grant execute on function public.hivra_shred_instance_encryption_key(uuid) to service_role;

-- Enforce monotonic crypto-shred irreversibility once shredded_at is set.
create or replace function public.guard_hivra_instance_encryption_key_shred()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.shredded_at is not null and (
       new.shredded_at is distinct from old.shredded_at
       or new.wrapped_dek is not null
       or new.kek_ref is not null
     ) then
    raise exception 'hivra_instance_encryption_keys crypto-shred is irreversible';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_hivra_instance_encryption_key_shred() from public, anon, authenticated;
grant execute on function public.guard_hivra_instance_encryption_key_shred() to service_role;

drop trigger if exists hivra_instance_encryption_keys_shred_guard on public.hivra_instance_encryption_keys;
create trigger hivra_instance_encryption_keys_shred_guard
  before update on public.hivra_instance_encryption_keys
  for each row execute function public.guard_hivra_instance_encryption_key_shred();

-- ============================================================================
-- 2. Owner-minted break-glass temporary access grants
-- ============================================================================

create table if not exists public.hivra_break_glass_grants (
  id                        uuid        primary key default gen_random_uuid(),
  jti                       uuid        not null unique,
  instance_id               uuid        not null references public.hivra_agents(id) on delete cascade,
  user_id                   text        not null check (char_length(btrim(user_id)) > 0),
  grantee_type              text        not null
                            check (grantee_type in ('hivra_support', 'team_member', 'external_auditor', 'owner_debug')),
  grantee_label             text        not null check (char_length(btrim(grantee_label)) between 1 and 120),
  grantee_actor_id          text        check (grantee_actor_id is null or char_length(btrim(grantee_actor_id)) between 1 and 120),
  scopes                    text[]      not null,
  reason                    text        not null check (char_length(btrim(reason)) between 1 and 500),
  token_sha256              text        unique check (token_sha256 is null or token_sha256 ~ '^[0-9a-f]{64}$'),
  step_up_verification_id   uuid,
  owner_key_sig_sha256      text        check (owner_key_sig_sha256 is null or owner_key_sig_sha256 ~ '^[0-9a-f]{64}$'),
  auth_mode                 text        not null check (auth_mode in ('step_up', 'owner_key', 'local_reauth')),
  status                    text        not null default 'pending_approval'
                            check (status in ('pending_approval', 'active', 'revoked', 'expired')),
  requested_ttl_seconds     integer     not null default 1800
                            check (requested_ttl_seconds between 300 and 14400),
  max_concurrent_sessions   integer     not null default 1
                            check (max_concurrent_sessions between 1 and 4),
  require_session_recording boolean     not null default true,
  approval_expires_at       timestamptz,
  expires_at                timestamptz not null,
  first_used_at             timestamptz,
  last_used_at              timestamptz,
  revoked_at                timestamptz,
  revoked_by                text        check (revoked_by is null or char_length(btrim(revoked_by)) between 1 and 128),
  created_at                timestamptz not null default now(),
  constraint hivra_break_glass_grants_scopes_valid
    check (
      cardinality(scopes) between 1 and 5
      and array_position(scopes, null) is null
      and scopes <@ array['logs:read', 'files:read', 'exec:bounded', 'shell:interactive', 'network:diag']::text[]
    ),
  constraint hivra_break_glass_grants_ttl_ceiling
    check (expires_at > created_at and expires_at <= created_at + interval '4 hours'),
  constraint hivra_break_glass_grants_pending_window
    check (
      status <> 'pending_approval'
      or (
        token_sha256 is null
        and approval_expires_at is not null
        and approval_expires_at > created_at
        and approval_expires_at <= created_at + interval '15 minutes'
      )
    ),
  constraint hivra_break_glass_grants_active_requires_token
    check (status <> 'active' or token_sha256 is not null),
  constraint hivra_break_glass_grants_auth_proof
    check (
      status = 'pending_approval'
      or (status in ('revoked', 'expired') and token_sha256 is null)
      or (auth_mode = 'step_up' and step_up_verification_id is not null)
      or (auth_mode = 'owner_key' and owner_key_sig_sha256 is not null)
      or auth_mode = 'local_reauth'
    ),
  constraint hivra_break_glass_grants_revoked_metadata
    check (status <> 'revoked' or (revoked_at is not null and revoked_by is not null)),
  constraint hivra_break_glass_grants_usage_order
    check (last_used_at is null or (first_used_at is not null and last_used_at >= first_used_at))
);

create index if not exists hivra_break_glass_grants_instance_status_idx
  on public.hivra_break_glass_grants (instance_id, status, expires_at desc);

create index if not exists hivra_break_glass_grants_user_created_idx
  on public.hivra_break_glass_grants (user_id, created_at desc);

create or replace function public.guard_hivra_break_glass_grant_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id <> old.id
     or new.jti <> old.jti
     or new.instance_id <> old.instance_id
     or new.user_id <> old.user_id
     or new.grantee_type <> old.grantee_type
     or new.grantee_label <> old.grantee_label
     or new.grantee_actor_id is distinct from old.grantee_actor_id
     or new.scopes <> old.scopes
     or new.reason <> old.reason
     or new.requested_ttl_seconds <> old.requested_ttl_seconds
     or new.max_concurrent_sessions <> old.max_concurrent_sessions
     or new.require_session_recording <> old.require_session_recording
     or new.created_at <> old.created_at then
    raise exception 'hivra_break_glass_grants immutable grant identity or scope fields cannot be modified';
  end if;

  if old.status in ('revoked', 'expired') and new.status <> old.status then
    raise exception 'hivra_break_glass_grants terminal status % cannot transition to %', old.status, new.status;
  end if;

  if old.status = 'active' and new.status = 'pending_approval' then
    raise exception 'hivra_break_glass_grants cannot revert from active to pending_approval';
  end if;

  if old.token_sha256 is not null and (
       new.token_sha256 is distinct from old.token_sha256
       or new.auth_mode <> old.auth_mode
       or new.step_up_verification_id is distinct from old.step_up_verification_id
       or new.owner_key_sig_sha256 is distinct from old.owner_key_sig_sha256
     ) then
    raise exception 'hivra_break_glass_grants token hash and auth proof are immutable once minted';
  end if;

  if old.status <> 'pending_approval' and new.expires_at > old.expires_at then
    raise exception 'hivra_break_glass_grants expires_at cannot be extended after activation';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_hivra_break_glass_grant_transition() from public, anon, authenticated;
grant execute on function public.guard_hivra_break_glass_grant_transition() to service_role;

drop trigger if exists hivra_break_glass_grants_transition_guard on public.hivra_break_glass_grants;
create trigger hivra_break_glass_grants_transition_guard
  before update on public.hivra_break_glass_grants
  for each row execute function public.guard_hivra_break_glass_grant_transition();

alter table public.hivra_break_glass_grants enable row level security;
revoke all on table public.hivra_break_glass_grants from public, anon, authenticated;
grant all on table public.hivra_break_glass_grants to service_role;

comment on table public.hivra_break_glass_grants is
  'Owner-minted, short-lived (5m..4h), narrowly scoped break-glass temporary access grants. Stores only token_sha256 (never raw hbg_ tokens) and enforces state-transition immutability. Service role only.';

-- ============================================================================
-- 3. Tamper-evident hash-chained access audit log (append-only + retention RPC)
-- ============================================================================

create table if not exists public.hivra_access_audit_chain (
  id           bigint      generated always as identity primary key,
  instance_id  uuid        not null,
  user_id      text        not null check (char_length(btrim(user_id)) > 0),
  seq          bigint      not null check (seq >= 0),
  event_at     timestamptz not null,
  actor_class  text        not null
               check (actor_class in ('owner', 'break_glass', 'system', 'denied', 'host_audit')),
  grant_id     uuid,
  channel      text        not null check (char_length(btrim(channel)) between 1 and 64),
  summary_json jsonb       not null default '{}'::jsonb
               check (jsonb_typeof(summary_json) = 'object'),
  prev_hash    text        not null check (prev_hash ~ '^[0-9a-f]{64}$'),
  entry_hash   text        not null check (entry_hash ~ '^[0-9a-f]{64}$'),
  guest_sig    text        not null check (char_length(btrim(guest_sig)) between 16 and 512),
  created_at   timestamptz not null default now(),
  constraint hivra_access_audit_chain_instance_seq_uniq unique (instance_id, seq)
);

create index if not exists hivra_access_audit_chain_instance_event_idx
  on public.hivra_access_audit_chain (instance_id, event_at desc);

create index if not exists hivra_access_audit_chain_user_event_idx
  on public.hivra_access_audit_chain (user_id, event_at desc);

create index if not exists hivra_access_audit_chain_event_at_idx
  on public.hivra_access_audit_chain (event_at);

create index if not exists hivra_access_audit_chain_grant_idx
  on public.hivra_access_audit_chain (grant_id)
  where grant_id is not null;

create or replace function public.prevent_hivra_access_audit_chain_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'hivra_access_audit_chain is append-only (UPDATE forbidden)';
  end if;

  if tg_op = 'DELETE' then
    if current_setting('hivra.audit_chain_retention_sweep', true) = 'on'
       and (
         current_user in ('service_role', 'postgres', 'supabase_admin')
         or pg_has_role(current_user, 'service_role', 'MEMBER')
       ) then
      return old;
    end if;
    raise exception 'hivra_access_audit_chain is append-only (use hivra_purge_expired_access_audit_chain for retention sweeps)';
  end if;

  return null;
end;
$$;

revoke all on function public.prevent_hivra_access_audit_chain_mutation() from public, anon, authenticated;
grant execute on function public.prevent_hivra_access_audit_chain_mutation() to service_role;

drop trigger if exists prevent_hivra_access_audit_chain_update on public.hivra_access_audit_chain;
create trigger prevent_hivra_access_audit_chain_update
  before update on public.hivra_access_audit_chain
  for each row execute function public.prevent_hivra_access_audit_chain_mutation();

drop trigger if exists prevent_hivra_access_audit_chain_delete on public.hivra_access_audit_chain;
create trigger prevent_hivra_access_audit_chain_delete
  before delete on public.hivra_access_audit_chain
  for each row execute function public.prevent_hivra_access_audit_chain_mutation();

-- Controlled service_role retention sweep RPC (enforces minimum 30-day audit retention floor).
create or replace function public.hivra_purge_expired_access_audit_chain(
  p_cutoff timestamptz,
  p_limit integer default 1000
)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_deleted integer := 0;
begin
  if not (
    current_user in ('service_role', 'postgres', 'supabase_admin')
    or pg_has_role(current_user, 'service_role', 'MEMBER')
  ) then
    raise exception 'hivra_purge_expired_access_audit_chain requires service_role';
  end if;

  if p_cutoff is null then
    raise exception 'p_cutoff must not be null';
  end if;

  if p_cutoff > now() - interval '30 days' then
    raise exception 'p_cutoff must be older than 30 days to preserve audit retention floor';
  end if;

  if p_limit is null or p_limit < 1 or p_limit > 10000 then
    raise exception 'p_limit must be between 1 and 10000';
  end if;

  perform set_config('hivra.audit_chain_retention_sweep', 'on', true);

  begin
    with doomed as (
      select id
        from public.hivra_access_audit_chain
       where event_at < p_cutoff
       order by event_at asc, id asc
       limit p_limit
    )
    delete from public.hivra_access_audit_chain as c
     using doomed as d
     where c.id = d.id;

    get diagnostics v_deleted = row_count;
  exception
    when others then
      perform set_config('hivra.audit_chain_retention_sweep', '', true);
      raise;
  end;

  perform set_config('hivra.audit_chain_retention_sweep', '', true);
  return v_deleted;
end;
$$;

revoke all on function public.hivra_purge_expired_access_audit_chain(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.hivra_purge_expired_access_audit_chain(timestamptz, integer) to service_role;

alter table public.hivra_access_audit_chain enable row level security;
revoke all on table public.hivra_access_audit_chain from public, anon, authenticated;
grant all on table public.hivra_access_audit_chain to service_role;

revoke all on sequence public.hivra_access_audit_chain_id_seq from public, anon, authenticated;
grant usage, select on sequence public.hivra_access_audit_chain_id_seq to service_role;

comment on table public.hivra_access_audit_chain is
  'Tamper-evident, guest-signed SHA-256 hash-chained access audit log (extends hivra_computer_access_log). Append-only via trigger; retention sweeps permitted only through hivra_purge_expired_access_audit_chain by service_role.';

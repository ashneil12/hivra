-- Security hardening for SQL function search_path and explicit table revokes:
-- 1. Pin SET search_path = '' on the 5 SECURITY INVOKER SQL helpers flagged by
--    Supabase Advisor `function_search_path_mutable` (all 5 use only pg_catalog
--    built-ins/operators and zero unqualified user relations).
-- 2. Idempotently drop the 2 unused legacy managed_venice rate-limit functions
--    if present (DROP FUNCTION IF EXISTS is a clean no-op on databases where
--    they were never created).
-- 3. Ensure explicit defense-in-depth REVOKE ALL ... FROM public, anon,
--    authenticated and GRANT ALL ... TO service_role on the 4 tables
--    (backfilling hivra_status_incidents and reinforcing explicit grants on
--    user_pool_preferences, hivra_lab_enrollments, and web_push_subscriptions).

set local lock_timeout = '5s';

-- 1. Pin immutable search_path on the 5 SECURITY INVOKER helpers.
alter function public.holder_admission_normalize_host_id(text)
  set search_path = '';

alter function public.holder_admission_tier_resources(text)
  set search_path = '';

alter function public.holder_hivra_size(numeric, numeric, text, jsonb)
  set search_path = '';

alter function public.holder_hermes_allocated(text, text)
  set search_path = '';

alter function public.normalize_proxmox_capacity_scope_id(text)
  set search_path = '';

-- Preserve service_role execute grants and explicit revokes on the 5 helpers.
revoke all on function
  public.holder_admission_normalize_host_id(text),
  public.holder_admission_tier_resources(text),
  public.holder_hivra_size(numeric, numeric, text, jsonb),
  public.holder_hermes_allocated(text, text),
  public.normalize_proxmox_capacity_scope_id(text)
  from public, anon, authenticated;

grant execute on function
  public.holder_admission_normalize_host_id(text),
  public.holder_admission_tier_resources(text),
  public.holder_hivra_size(numeric, numeric, text, jsonb),
  public.holder_hermes_allocated(text, text),
  public.normalize_proxmox_capacity_scope_id(text)
  to service_role;

-- 2. Idempotently retire the 2 unused legacy managed_venice rate-limit functions if present.
drop function if exists public.managed_venice_check_and_increment_user_rate_limit(
  text,
  timestamp with time zone,
  timestamp with time zone,
  integer
);

drop function if exists public.managed_venice_cleanup_user_rate_limit_buckets(
  timestamp with time zone
);

-- 3. Backfill explicit defense-in-depth table revokes and service_role grants.
revoke all on table public.hivra_status_incidents from public, anon, authenticated;
grant all on table public.hivra_status_incidents to service_role;

revoke all on table public.user_pool_preferences from public, anon, authenticated;
grant all on table public.user_pool_preferences to service_role;

revoke all on table public.hivra_lab_enrollments from public, anon, authenticated;
grant all on table public.hivra_lab_enrollments to service_role;

revoke all on table public.web_push_subscriptions from public, anon, authenticated;
grant all on table public.web_push_subscriptions to service_role;

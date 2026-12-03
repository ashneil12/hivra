-- Defense-in-depth parity with 20261202170000_web_push_subscriptions_grants.sql:
-- revoke default API-role grants on tables created without explicit REVOKE statements.

revoke all on table public.user_pool_preferences from public, anon, authenticated;
grant all on table public.user_pool_preferences to service_role;

revoke all on table public.hivra_lab_enrollments from public, anon, authenticated;
grant all on table public.hivra_lab_enrollments to service_role;

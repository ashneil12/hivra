-- Match public.device_tokens service-role-only table privileges on public.web_push_subscriptions.
-- RLS is already enabled with no public policies; revoking table grants from
-- public, anon, and authenticated enforces defense-in-depth parity.

revoke all on table public.web_push_subscriptions from public, anon, authenticated;
grant all on table public.web_push_subscriptions to service_role;

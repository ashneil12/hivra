-- Web Push (VAPID / RFC 8291) subscriptions for installed Hivra PWAs
-- (iOS 16.4+ Home Screen Safari, Android Chrome/Edge, Desktop browsers).
--
-- Service-role only (RLS enabled with no public policies), matching device_tokens.
-- Endpoint is globally unique so re-subscribing a shared browser profile reassigns
-- the subscription cleanly to the currently signed-in user.

create table if not exists public.web_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists web_push_subscriptions_user_enabled_idx
  on public.web_push_subscriptions (user_id)
  where enabled = true;

alter table public.web_push_subscriptions enable row level security;

comment on table public.web_push_subscriptions is
  'Browser Web Push (VAPID) subscriptions for Hivra PWA push notifications.';

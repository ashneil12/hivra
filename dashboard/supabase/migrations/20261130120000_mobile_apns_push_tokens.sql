-- Additive APNs push support for native iOS builds alongside Expo push tokens.
--
-- Existing rows default to push_provider = 'expo' with apns_environment = null.
-- Native SwiftUI iOS clients register raw APNs hex device tokens stored under
-- expo_push_token as `apns:<environment>:<lowercased_hex>` so the existing
-- table-wide unique index (`device_tokens_expo_push_token_key`) continues to
-- enforce device-scoped upsert reassignment without breaking Expo callers.

alter table public.device_tokens
  add column if not exists push_provider text not null default 'expo'
    check (push_provider in ('expo', 'apns'));

alter table public.device_tokens
  add column if not exists apns_environment text
    check (apns_environment is null or apns_environment in ('production', 'sandbox'));

comment on column public.device_tokens.push_provider is
  'Push delivery backend for this token: expo (Expo Push Service) or apns (direct Apple Push Notification service).';

comment on column public.device_tokens.apns_environment is
  'APNs target environment (production or sandbox) when push_provider = apns; null for Expo tokens.';

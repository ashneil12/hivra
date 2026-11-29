alter table public.hivra_agent_ingress
  add column if not exists wake_host_slot_release_until timestamptz,
  add column if not exists wake_host_slot_release_generation integer;

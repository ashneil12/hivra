alter table public.hivra_agent_ingress
  add column if not exists wake_ssh_session_until timestamptz,
  add column if not exists wake_ssh_session_generation integer;

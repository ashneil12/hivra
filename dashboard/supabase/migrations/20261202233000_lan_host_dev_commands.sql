-- Expand hivra_host_commands.kind check constraint for developer-agent workflows:
-- binary-safe workspace-jailed file transfer, managed background jobs, and listening service discovery.
-- Append-only migration; preserves RLS and service_role-only grants on public.hivra_host_commands.

alter table public.hivra_host_commands
  drop constraint if exists hivra_host_commands_kind_check;

alter table public.hivra_host_commands
  add constraint hivra_host_commands_kind_check
  check (
    kind in (
      'shell',
      'screenshot',
      'input',
      'desktop_stream_info',
      'power',
      'file_read',
      'file_write',
      'job_start',
      'job_status',
      'job_logs',
      'job_kill',
      'service_list'
    )
  );

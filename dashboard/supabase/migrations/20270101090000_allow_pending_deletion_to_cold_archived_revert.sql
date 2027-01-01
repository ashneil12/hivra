-- Allow active paid-entitlement reverts from pending_deletion back to cold_archived.
--
-- /api/cron/cold-retention-sweep (Pass B) reverts pending_deletion rows back to
-- cold_archived (clearing scheduled_deletion_at) when the owner has an active
-- paid entitlement. public.hermes_instance_lifecycle_allowed() previously omitted
-- ('pending_deletion','cold_archived'), causing trigger
-- hermes_instances_protect_archive_lifecycle to raise check_violation (23514).
--
-- All archive-protection trigger guards in hermes_instance_protect_archive_lifecycle()
-- remain unchanged and enforced unconditionally at the database boundary: transitions
-- during retention_archive_purge, cold_archive_reencrypt, or owner_archive_delete,
-- and deletions while archive_uri IS NOT NULL, remain blocked.

create or replace function public.hermes_instance_lifecycle_allowed(p_from text, p_to text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_from = p_to or (p_from, p_to) in (
    ('pending','provisioning'), ('pending','failed'), ('pending','deleting'), ('pending','deleted'),
    ('provisioning','active'), ('provisioning','paused'), ('provisioning','failed'), ('provisioning','deleting'), ('provisioning','deleted'),
    ('active','provisioning'), ('active','paused'), ('active','suspended'), ('active','failed'), ('active','deleting'), ('active','deleted'),
    ('paused','provisioning'), ('paused','active'), ('paused','suspended'), ('paused','failed'), ('paused','deleting'), ('paused','deleted'), ('paused','archiving'),
    ('suspended','provisioning'), ('suspended','active'), ('suspended','paused'), ('suspended','failed'), ('suspended','deleting'), ('suspended','deleted'),
    ('failed','provisioning'), ('failed','active'), ('failed','paused'), ('failed','restoring'), ('failed','deleting'), ('failed','deleted'),
    ('deleting','deleted'), ('deleting','failed'),
    ('archiving','paused'), ('archiving','cold_archived'), ('archiving','failed'),
    ('cold_archived','restoring'), ('cold_archived','pending_deletion'), ('cold_archived','deleting'), ('cold_archived','deleted'),
    ('pending_deletion','restoring'), ('pending_deletion','cold_archived'), ('pending_deletion','deleting'), ('pending_deletion','deleted'),
    ('restoring','active'), ('restoring','cold_archived'), ('restoring','pending_deletion'), ('restoring','failed')
  );
$$;

revoke all on function public.hermes_instance_lifecycle_allowed(text, text) from public, anon, authenticated;
grant execute on function public.hermes_instance_lifecycle_allowed(text, text) to service_role;

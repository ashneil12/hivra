-- Allow Private Preview Links (hivra_fleet_preview_links) to target either a
-- paired home host (host_id) OR a Hivra Cloud computer (computer_id) so preview
-- links keep working when the developer's laptop lid is closed.

ALTER TABLE public.hivra_fleet_preview_links
  ALTER COLUMN host_id DROP NOT NULL;

ALTER TABLE public.hivra_fleet_preview_links
  ADD COLUMN IF NOT EXISTS computer_id uuid REFERENCES public.hivra_agents(id) ON DELETE CASCADE;

ALTER TABLE public.hivra_fleet_preview_links
  DROP CONSTRAINT IF EXISTS hivra_fleet_preview_links_target_xor_check;

ALTER TABLE public.hivra_fleet_preview_links
  ADD CONSTRAINT hivra_fleet_preview_links_target_xor_check
  CHECK ((host_id IS NOT NULL) <> (computer_id IS NOT NULL));

CREATE INDEX IF NOT EXISTS idx_hivra_fleet_preview_links_computer
  ON public.hivra_fleet_preview_links (user_id, computer_id)
  WHERE computer_id IS NOT NULL;

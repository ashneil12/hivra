-- Add scoped custom services configuration storage + optimistic CAS version to hivra_agents computers.
-- Additive, idempotent, and backward compatible with existing deployments.
ALTER TABLE public.hivra_agents
  ADD COLUMN IF NOT EXISTS custom_services jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS custom_services_version bigint NOT NULL DEFAULT 0;

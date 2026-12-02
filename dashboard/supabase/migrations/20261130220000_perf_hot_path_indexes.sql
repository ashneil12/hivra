-- Hot-path composite and partial indexes identified during whole-codebase
-- performance review. Plain CREATE INDEX IF NOT EXISTS matches repo migration
-- convention (transactional runners and PGlite disallow CONCURRENTLY).

-- 1. recover-stuck-hivra-agents (every 2 min): avoids full table scan on hivra_agents
CREATE INDEX IF NOT EXISTS idx_hivra_agents_active_operation
  ON public.hivra_agents (operation_started_at ASC)
  WHERE operation_id IS NOT NULL;

-- 2. ops_events open alerts per instance/source (hit by /api/instances and health/egress sweeps)
CREATE INDEX IF NOT EXISTS idx_ops_events_open_instance_source_last_seen
  ON public.ops_events (instance_id, source, last_seen_at DESC)
  WHERE archived_at IS NULL;

-- 3. /api/activity lifecycle lane query excluding noisy OTLP rows
CREATE INDEX IF NOT EXISTS idx_hivra_agent_events_user_lifecycle
  ON public.hivra_agent_events (user_id, created_at DESC)
  WHERE event NOT IN ('otel_span', 'otel_log');

-- 4. expire-pending-prompts (every 2 min): unnotified open prompts ordered by created_at
CREATE INDEX IF NOT EXISTS idx_instance_pending_prompts_unnotified
  ON public.instance_pending_prompts (created_at ASC)
  WHERE resolved_at IS NULL AND notified_at IS NULL;

-- 5. /api/infrastructure/connections: lookup secrets by user_id
CREATE INDEX IF NOT EXISTS idx_infrastructure_connection_secrets_user
  ON public.infrastructure_connection_secrets (user_id);

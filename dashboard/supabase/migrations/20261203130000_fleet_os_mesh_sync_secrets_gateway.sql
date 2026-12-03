-- Fleet OS 5 Pillars: Shared Projects (Mutagen), Private Preview Links,
-- Fleet Model Gateway, Encrypted Fleet Secrets, and Network Services / NAS Board.

ALTER TABLE public.hivra_host_commands
  DROP CONSTRAINT IF EXISTS hivra_host_commands_kind_check;

ALTER TABLE public.hivra_host_commands
  ADD CONSTRAINT hivra_host_commands_kind_check CHECK (
    kind IN (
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
      'service_list',
      'sync_apply',
      'sync_status',
      'sync_pause',
      'sync_resume',
      'sync_terminate',
      'http_proxy',
      'nas_mount',
      'nas_status'
    )
  );

-- 1. Shared Projects (Mutagen workspace sync across fleet computers)
CREATE TABLE IF NOT EXISTS public.hivra_fleet_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  name text NOT NULL,
  slug text NOT NULL,
  alpha_host_id uuid NOT NULL REFERENCES public.hivra_host_nodes(id) ON DELETE CASCADE,
  alpha_path text NOT NULL,
  peer_targets jsonb NOT NULL DEFAULT '[]'::jsonb,
  ignore_patterns text[] NOT NULL DEFAULT ARRAY['node_modules', '.git/index.lock', '.next', 'target']::text[],
  sync_mode text NOT NULL DEFAULT 'two-way-safe' CHECK (sync_mode IN ('two-way-safe', 'two-way-resolved', 'one-way-replica')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'conflict', 'error')),
  last_synced_at timestamptz,
  sync_telemetry jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_hivra_fleet_projects_user ON public.hivra_fleet_projects (user_id, updated_at DESC);

ALTER TABLE public.hivra_fleet_projects ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.hivra_fleet_projects FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hivra_fleet_projects TO service_role;

-- 2. Private Preview Links (owner-authenticated HTTP tunnel & Tailnet fast path)
CREATE TABLE IF NOT EXISTS public.hivra_fleet_preview_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  host_id uuid NOT NULL REFERENCES public.hivra_host_nodes(id) ON DELETE CASCADE,
  label text NOT NULL,
  slug text NOT NULL,
  target_port integer NOT NULL CHECK (target_port BETWEEN 1 AND 65535),
  access_mode text NOT NULL DEFAULT 'owner-only' CHECK (access_mode IN ('owner-only', 'tailnet-direct')),
  enabled boolean NOT NULL DEFAULT true,
  last_accessed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_hivra_fleet_preview_links_user ON public.hivra_fleet_preview_links (user_id, created_at DESC);

ALTER TABLE public.hivra_fleet_preview_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.hivra_fleet_preview_links FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hivra_fleet_preview_links TO service_role;

-- 3. Fleet Model & Subscription Gateway (multi-account pool + cooldown failover)
CREATE TABLE IF NOT EXISTS public.hivra_fleet_model_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  label text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('openai', 'anthropic', 'openrouter', 'ollama-host', 'vllm-host')),
  host_id uuid REFERENCES public.hivra_host_nodes(id) ON DELETE SET NULL,
  encrypted_api_key text,
  key_preview text,
  models text[] NOT NULL DEFAULT '{}'::text[],
  priority integer NOT NULL DEFAULT 100,
  enabled boolean NOT NULL DEFAULT true,
  cooldown_until timestamptz,
  total_requests bigint NOT NULL DEFAULT 0,
  last_error text,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hivra_fleet_model_accounts_user ON public.hivra_fleet_model_accounts (user_id, priority ASC, created_at ASC);

ALTER TABLE public.hivra_fleet_model_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.hivra_fleet_model_accounts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hivra_fleet_model_accounts TO service_role;

-- 4. Fleet Secrets Vault (encrypted at rest, zero-disk server-side ephemeral injection)
CREATE TABLE IF NOT EXISTS public.hivra_fleet_secrets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  environment text NOT NULL DEFAULT 'default',
  project_slug text NOT NULL DEFAULT '',
  key_name text NOT NULL CHECK (key_name ~ '^[A-Za-z_][A-Za-z0-9_]{0,63}$'),
  encrypted_value text NOT NULL,
  value_preview text NOT NULL,
  allowed_host_ids uuid[],
  last_injected_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, environment, project_slug, key_name)
);

CREATE INDEX IF NOT EXISTS idx_hivra_fleet_secrets_user ON public.hivra_fleet_secrets (user_id, environment, project_slug);

ALTER TABLE public.hivra_fleet_secrets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.hivra_fleet_secrets FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hivra_fleet_secrets TO service_role;

-- 5. Network Services & NAS Storage Board
CREATE TABLE IF NOT EXISTS public.hivra_fleet_services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  host_id uuid NOT NULL REFERENCES public.hivra_host_nodes(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'service' CHECK (kind IN ('service', 'nas-share', 'runner', 'dashboard', 'database', 'model-server')),
  name text NOT NULL,
  port integer CHECK (port IS NULL OR (port BETWEEN 1 AND 65535)),
  health_path text,
  share_uri text,
  mount_point text,
  status text NOT NULL DEFAULT 'unknown' CHECK (status IN ('healthy', 'unreachable', 'offline', 'mounted', 'unknown')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hivra_fleet_services_user ON public.hivra_fleet_services (user_id, kind, name);

ALTER TABLE public.hivra_fleet_services ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.hivra_fleet_services FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hivra_fleet_services TO service_role;

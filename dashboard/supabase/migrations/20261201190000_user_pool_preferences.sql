-- User-selected pool control mode (basic vs. advanced) and shared headroom
-- oversubscription ratio (1.0x dedicated up to plan maximum 3.0x).
-- Storage GB is never oversubscribed.

CREATE TABLE IF NOT EXISTS public.user_pool_preferences (
  user_id TEXT PRIMARY KEY,
  control_mode TEXT NOT NULL DEFAULT 'basic'
    CHECK (control_mode IN ('basic', 'advanced')),
  oversubscription_ratio NUMERIC(3, 1) NOT NULL DEFAULT 2.0
    CHECK (oversubscription_ratio >= 1.0 AND oversubscription_ratio <= 3.0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.user_pool_preferences ENABLE ROW LEVEL SECURITY;

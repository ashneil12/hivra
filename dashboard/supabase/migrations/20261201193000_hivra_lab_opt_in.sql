-- Hivra Lab early-access opt-in table for verified holders and paid plans.

CREATE TABLE IF NOT EXISTS public.hivra_lab_enrollments (
  user_id TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.hivra_lab_enrollments ENABLE ROW LEVEL SECURITY;

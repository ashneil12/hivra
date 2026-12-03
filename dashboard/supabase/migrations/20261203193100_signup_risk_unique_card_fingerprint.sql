-- Enforce physical-card uniqueness across satisfied signup risk assessments at the DB layer
-- so concurrent setup_intent.succeeded webhooks cannot bypass the cross-account card gate.

create unique index if not exists uq_signup_risk_satisfied_card_fingerprint
  on public.signup_risk_assessments (card_fingerprint)
  where card_satisfied_at is not null and card_fingerprint is not null;

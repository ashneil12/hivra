-- Enforce physical-card uniqueness across satisfied signup risk assessments at the DB layer
-- so concurrent setup_intent.succeeded webhooks cannot bypass the cross-account card gate.
-- Deduplicate any pre-existing historical collisions (preserving the earliest satisfied row)
-- so the unique index builds cleanly on existing databases.

with ranked as (
  select
    user_id,
    row_number() over (
      partition by card_fingerprint
      order by card_satisfied_at asc, user_id asc
    ) as rn
  from public.signup_risk_assessments
  where card_satisfied_at is not null
    and card_fingerprint is not null
)
update public.signup_risk_assessments as s
set card_satisfied_at = null
from ranked
where s.user_id = ranked.user_id
  and ranked.rn > 1;

create unique index if not exists uq_signup_risk_satisfied_card_fingerprint
  on public.signup_risk_assessments (card_fingerprint)
  where card_satisfied_at is not null and card_fingerprint is not null;

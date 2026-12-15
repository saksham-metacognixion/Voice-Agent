-- ADR 0055 §7: what the last failed try of a delivery met, so "it failed once" has a cause.
-- A step of ours, the HTTP status, and a short word (HubSpot's error category, or the kind of
-- network failure). Never a response body. Kept when a later try goes through.
-- Additive only.

ALTER TABLE "integration_deliveries"
  ADD COLUMN "last_step"       text,
  ADD COLUMN "last_status"     integer,
  ADD COLUMN "last_error"      text,
  ADD COLUMN "last_attempt_at" timestamp(3);

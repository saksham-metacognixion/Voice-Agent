-- ADR 0055 addendum (15 Dec): a connection is proved before its automations read "running".
-- Additive only: six columns and one index.

ALTER TABLE "integration_connections"
  ADD COLUMN "verified_at" TIMESTAMP(3),
  ADD COLUMN "checked_at" TIMESTAMP(3),
  ADD COLUMN "check_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "check_step" TEXT,
  ADD COLUMN "check_status" INTEGER,
  ADD COLUMN "check_error" TEXT;

-- A connection that has already delivered a lead is proved by that.
UPDATE "integration_connections" c
SET "verified_at" = s.first_sent
FROM (
  SELECT tenant_id, provider, min(settled_at) AS first_sent
  FROM integration_deliveries
  WHERE status = 'sent' AND settled_at IS NOT NULL
  GROUP BY tenant_id, provider
) s
WHERE s.tenant_id = c.tenant_id AND s.provider = c.provider;

-- The ops alert asks every minute for the sends that failed lately, across workspaces.
CREATE INDEX "integration_deliveries_failed_idx" ON "integration_deliveries" ("settled_at") WHERE "status" = 'failed';

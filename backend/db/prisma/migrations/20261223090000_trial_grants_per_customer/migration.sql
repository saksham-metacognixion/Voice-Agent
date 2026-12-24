-- ADR 0057: the free trial is the customer's, not the workspace's.
--
-- Additive only (ADR 0034): one new table, one partial unique index on the ledger, and a
-- backfill. The previous image keeps running on this schema; a workspace it creates between
-- this migration and the restart is caught by the same rule in `WalletService.claimTrial`
-- (a legacy trial row in a workspace the person created or owns), so that gap cannot hand
-- out a second trial either.

-- 1. One row per person per trial programme. The unique key is what stops two concurrent
--    workspace creations from both granting: the second INSERT waits on the first's
--    index entry and then does nothing.
CREATE TABLE "trial_grants" (
  "id"          UUID          NOT NULL DEFAULT gen_random_uuid(),
  "user_id"     UUID          NOT NULL,
  "program"     TEXT          NOT NULL DEFAULT 'signup',
  -- The workspace the credits went to. Kept as history: no workspace can be hard-deleted
  -- once it has ledger rows (the append-only trigger), so this never dangles.
  "tenant_id"   UUID          NOT NULL,
  "credits"     DECIMAL(12, 2) NOT NULL,
  -- `workspace_created`: granted by POST /workspaces. `backfill`: a trial given before this
  -- table existed, recorded so that person is not eligible again (credits = what was given).
  "source"      TEXT          NOT NULL,
  "created_at"  TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "trial_grants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "trial_grants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "trial_grants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "trial_grants_program_check" CHECK ("program" IN ('signup')),
  CONSTRAINT "trial_grants_source_check" CHECK ("source" IN ('workspace_created', 'backfill')),
  CONSTRAINT "trial_grants_credits_check" CHECK ("credits" >= 0)
);
CREATE UNIQUE INDEX "trial_grants_user_program_key" ON "trial_grants" ("user_id", "program");
CREATE INDEX "trial_grants_tenant_id_idx" ON "trial_grants" ("tenant_id");

COMMENT ON INDEX "trial_grants_user_program_key" IS
  'One automatic trial per person, whatever number of workspaces they create (ADR 0057).';

-- Append-only, like the ledger it explains: a grant is never edited, and deleting one
-- would make its person eligible again.
CREATE TRIGGER trial_grants_append_only
  BEFORE UPDATE OR DELETE ON "trial_grants"
  FOR EACH ROW EXECUTE FUNCTION app.reject_history_mutation();

-- Staff-only, like `exchange_rates`: workspace creation runs on the admin connection
-- (ADR 0006), and no customer route reads it. RLS on with no portal_app policy.
GRANT SELECT, INSERT ON TABLE "trial_grants" TO portal_admin;
ALTER TABLE "trial_grants" ENABLE ROW LEVEL SECURITY;
CREATE POLICY trial_grants_admin_all ON "trial_grants" FOR ALL TO portal_admin
  USING (true) WITH CHECK (true);

-- 2. A grant is credited once. New trial rows carry `ref_type = 'trial_grant'` and the
--    grant's id; legacy rows (`ref_type = 'trial'`, no ref_id) are outside the predicate.
CREATE UNIQUE INDEX IF NOT EXISTS "credit_ledger_trial_grant_once_idx"
  ON "credit_ledger" ("ref_id")
  WHERE reason = 'trial' AND ref_type = 'trial_grant';

COMMENT ON INDEX "credit_ledger_trial_grant_once_idx" IS
  'One ledger credit per trial_grants row (ADR 0057).';

-- 3. Backfill. Everyone who already received a trial stays ineligible: the person who
--    created the workspace (`audit_log` `workspace.created`) and its current owner(s),
--    who may differ after an ownership transfer. Both are marked: ineligible is the safe
--    side when history cannot say which of them "had" the trial. One row per person, for
--    their earliest trial. Only trial rows not written from a grant count, the predicate
--    `claimTrial` uses too, so this statement can be run again safely. Nothing here touches
--    a balance or a ledger row.
INSERT INTO "trial_grants" ("user_id", "program", "tenant_id", "credits", "source", "created_at")
SELECT DISTINCT ON (p.user_id) p.user_id, 'signup', p.tenant_id, p.delta, 'backfill', p.created_at
FROM (
  SELECT a.actor_user_id AS user_id, l.tenant_id, l.delta, l.created_at
  FROM "credit_ledger" l
  JOIN "audit_log" a
    ON a.tenant_id = l.tenant_id AND a.action = 'workspace.created' AND a.actor_user_id IS NOT NULL
  WHERE l.reason = 'trial' AND l.ref_type IS DISTINCT FROM 'trial_grant'
  UNION ALL
  SELECT m.user_id, l.tenant_id, l.delta, l.created_at
  FROM "credit_ledger" l
  JOIN "memberships" m ON m.tenant_id = l.tenant_id AND m.role = 'owner'
  WHERE l.reason = 'trial' AND l.ref_type IS DISTINCT FROM 'trial_grant'
) p
ORDER BY p.user_id, p.created_at
ON CONFLICT ("user_id", "program") DO NOTHING;

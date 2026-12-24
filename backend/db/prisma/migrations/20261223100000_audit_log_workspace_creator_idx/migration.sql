-- ADR 0057: `WalletService.claimTrial` and `GET /me` ask "which workspaces did this person
-- create?" (a legacy trial in one of them is their trial). `audit_log` is indexed by
-- workspace only, so that question scanned the whole append-only table inside the
-- POST /workspaces transaction. One entry per workspace ever created.
--
-- Additive (ADR 0034). Not CONCURRENTLY: Prisma runs a migration in a transaction, and the
-- build reads one row per workspace.
CREATE INDEX IF NOT EXISTS "audit_log_workspace_creator_idx"
  ON "audit_log" ("actor_user_id")
  WHERE action = 'workspace.created';

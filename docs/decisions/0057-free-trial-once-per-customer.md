# 0057 — The free trial is the customer's, once (23 Dec 2026)

## Status
Implemented and tested locally. Not deployed. The historical repeats are **reported, not
reversed**: any balance adjustment waits for an explicit decision (see "Historical repeats").

## Problem
Spec §5.4 gives a free trial of 20 credits. `WorkspacesService.create` granted it to every new
workspace: `WalletService.trialGrant` asked only "does *this workspace* already have a `trial`
ledger row?", which a new workspace never has. One person could create workspace after workspace
under different names and collect 20 credits each time. A paid customer did exactly that on
staging ("Oraly QA — Free Trial Cost Test").

The double-click guard (an advisory lock on user + normalised name, returning the existing
workspace) stopped only the same name twice. Different names, concurrent or not, each granted.
Renaming the first workspace freed its old name for another grant.

## Decision

### 1. One automatic trial per person, recorded in `trial_grants`
The customer is the `users` row: one per email, and a second sign-in identity for an email that
already has a row is refused (`UsersService.refuseSecondIdentity`), so `users.id` is the canonical
identity. POST /workspaces requires a verified email, so that person is verified.

`trial_grants` (`user_id`, `program`, `tenant_id`, `credits`, `source`, `created_at`) holds one row
per person per programme (`trial_grants_user_program_key` on `(user_id, program)`; the only programme
is `signup`). `tenant_id` is the workspace the credits went to, kept as history. The table is
append-only (`app.reject_history_mutation`, the ledger's trigger), staff-side only (RLS on, no
`portal_app` grant), and its foreign keys are `RESTRICT`: neither the person nor the workspace can be
deleted while the grant exists.

### 2. The claim is the INSERT, inside the workspace's transaction
`claimTrial(tx, userId, workspaceId, credits)` in `modules/wallet/wallet.service.ts`:

1. a row for the person already → null (the fast path);
2. a **legacy** trial (a `trial` ledger row whose `ref_type` is not `trial_grant`) in a workspace the
   person created (`audit_log` `workspace.created`) → recorded as a `backfill` grant, null. Owning
   such a workspace counts only when it has no creator on record (24 Dec, after review: counted
   always, this rule would have denied a trial for good to anyone later made owner of another
   person's old workspace, against the Consequences below). The migration's backfill is the one
   place a current owner is marked beside the creator, once, for owners as of the deploy;
3. otherwise `INSERT … ON CONFLICT (user_id, program) DO NOTHING RETURNING id`.

Step 3 is the decision, not the reads before it. A concurrent claim for the same person blocks on the
first one's index entry and, once it commits, inserts nothing; if the first rolls back, the waiting
one claims. `trialGrant` then credits the wallet with `ref_type = 'trial_grant'`, `ref_id = <grant id>`.
All of it runs in the one POST /workspaces transaction with the tenant, membership, settings and audit
row (§13.2), so a failure anywhere leaves no workspace, no grant and no credit, and the person stays
eligible for the retry.

`credit_ledger_trial_grant_once_idx` (unique `ref_id` where `reason = 'trial' AND ref_type =
'trial_grant'`) makes one grant one credit, like the call and rental indexes.

A second workspace is created exactly as before, with no ledger row; its `workspace.created` audit
row says `trial_credits: 0`. Nothing else about workspaces changes: names, limits, roles.

### 3. Existing customers stay ineligible
The migration backfills a `backfill` grant for everyone who already had a trial: the creator of each
workspace with a legacy trial row and its current owner (they differ after an ownership transfer;
marking both is the safe side when history cannot say who "had" it). Earliest trial per person,
`ON CONFLICT DO NOTHING`, re-runnable. Step 2 of the claim applies the same rule at request time,
which covers a workspace created by the previous image between the migration and the restart.

Measured locally on the dev database before writing this: 192 trial rows, 182 people, every row
attributable (0 unattributed), no workspace with two trial rows; the backfill wrote 182 grants.

### 4. Not changed
The 20-credit amount, its 30-day validity, pricing, the ledger rules, and the trial's other limits.
`WalletService.grantTrial(workspaceId, userId)` is the same rule for scripts and tests; no route
calls it.

## Historical repeats
`backend/db/scripts/trial-grants-audit.sql` (read-only) lists every person with more than one trial:
workspaces, trial credits, the repeats, balances, paid purchases, credits used on calls, and how each
grant was attributed. **Nothing is deducted.** A repeat trial's credits may already be spent, or sit
in a lot FIFO will draw before purchased credits, so a deduction could reach money the customer paid
for. Any adjustment is a staff credit adjustment (SA, `adjustment` row, audited), decided per
customer from that report.

## Agent creation and generation (investigated, not changed)
- `POST /agents` skips `max_agents` until `onboarding_completed_at`, on purpose (W1 makes an agent
  per template pick, QA-078). Only a paid activation sets that column, so a trial workspace never
  reaches the cap: by direct API call it can create agents without limit. `/duplicate` is always capped.
- `generate` and `feedback` have no hourly or daily count: one active job per (agent, type) and the
  global `pause_generation` switch. With unlimited agents, generation spend has no per-workspace bound.
- The photo path of `documents/extract` (a vision call) has no rate limit or verified-email check;
  `brief/from-answers` (30/h) and `test-decision` (20/h) do.
- Token usage is kept in `jobs.steps_json.usage` only; no report prices it.

No limit was added: the intended W1 behaviour and any generation quota are the spec owner's to set.
Proposals, in order of value: count only agents that have a script (or soft-delete a replaced W1 pick)
so the trial's `max_agents: 1` applies during onboarding; an hourly generation window per workspace
in the shape of `briefAnswersWindow`; the same window and `@RequireEmailVerified()` on the photo path.

## Consequences
- A person who has had a trial gets none for any later workspace, whatever its name, however many
  are made at once, after renaming, losing or handing over the first one.
- Someone else made owner of a trial workspace keeps their own first trial (it follows who received
  it), whether that workspace's trial was a grant or a legacy row. An invited member of a trial
  workspace also keeps theirs. The exception is an owner as of the migration, marked by the backfill.
- `GET /me` answers `trial_available` (`trialAvailable()`, the claim's two reads without the claim),
  so the workspace form does not promise credits a second workspace will not get. It is what a
  screen says; the claim stays the decision.
- `audit_log_workspace_creator_idx` (`actor_user_id` where `action = 'workspace.created'`) is behind
  the legacy lookup, which runs inside the POST /workspaces transaction.
- A new email address is a new person. Disposable domains are refused (ADR 0025); other ones are not.
- Deleting a `users` row that holds a grant fails. Nothing in the code deletes users today; a future
  §17 erasure of a person must decide what to keep of the grant.

## Exit check
`pnpm --filter @portal/api test:e2e test/d43-trial-once.e2e.test.ts` (23) and
`pnpm --filter @portal/db test:e2e test/trial-grants.e2e.test.ts` (5).

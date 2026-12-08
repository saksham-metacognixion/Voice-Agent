# QA cards to file: Leads stuck detection (CRM §5.7, §14.5, ADR 0053 §12)

Not filed: the ClickUp daily limit was reached on 7 Dec 2026. List "Unit Testing"
(`1300240000010014`), tag `adr-0053`, Test Framework Vitest. Both ran green on 7 Dec 2026.
The code is not committed yet, so no commit is named.

## 1. Stuck leads: when a lead counts as stuck, and what its task is called

- Test Focus: business rule. Covered Component: `shared/schemas/src/leads.ts` — `stuckVerdict`, `stuckBlocker`, `stuckTaskTitle`. Mocked Services: None.
- Proves:
  - a lead spoken to twice at a stage with a required field still unknown is stuck on that field;
  - with every required field known, the stage's own touches and days are used, and the funnel's where the stage sets none;
  - a lead at Won or Lost is never stuck;
  - only a missing field is recorded as a blocker; days and touches record none;
  - a task title fills the lead's name, the stage and the blocker, drops any other placeholder, and with no blocker ends cleanly ("… stuck at Reached", not "… stuck at Reached on").
- Command: `cd shared/schemas && npx vitest run src/leads.test.ts --config /dev/null -t "stuck"` → 10 passed.

## 2. Stuck leads: the hourly job flags once and runs the stage's playbook once

- Test Focus: scheduled job. Covered Component: `backend/api/src/modules/leads/stuck-leads.service.ts`. Mocked Services: Database (real Postgres and Redis).
- Proves:
  - 6 days at a stage of a 5-day funnel is flagged with no blocker; 4 days is not;
  - two conversations at Contacted with `need` unknown is flagged `missing_field:need`; one conversation is not;
  - a stage's own days win over the funnel's;
  - `task`: one task, "Call Maria Lopez yourself: stuck at Reached on no budget yet", and still one after a second run;
  - `mark_lost`: the lead is at Lost with reason `other`, the history says "Stuck: 8 days at this stage" by the system, its queued call is cancelled;
  - `retry_alternate`: the approach is kept on the timeline and no call is queued;
  - `handoff` on Growth: the date is kept and no lead is made; on Starter (after a downgrade) the lead is flagged `handoff_not_in_plan` and nothing is scheduled;
  - a workspace with Leads off, and parked, won and deleted leads, are left alone;
  - two leads flagged in one run give one bell row with `count: 2`, and a second run adds none;
  - a move by hand clears the flag and the lead can be flagged again at its new stage;
  - another workspace's fresh lead is untouched.
- Command: `pnpm --filter @portal/api test:e2e test/d28-stuck-leads.e2e.test.ts` → 14 passed.

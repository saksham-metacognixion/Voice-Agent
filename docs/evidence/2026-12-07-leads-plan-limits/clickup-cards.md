# QA cards to file: Leads plan limits (CRM §5.10, §11, ADR 0053 §11)

Not filed: the ClickUp daily limit was reached on 7 Dec 2026. List "Unit Testing"
(`1300240000010014`), tag `adr-0053`, Test Framework Vitest. All four ran green on 7 Dec 2026.
The code is not committed yet, so no commit is named.

## 1. Leads plan limits: what a change to a funnel may ask of the plan

- Test Focus: business rule. Covered Component: `shared/schemas/src/leads.ts` — `funnelLimitProblems`, `funnelFieldCount`, `DEFAULT_LEAD_LIMITS`. Mocked Services: None.
- Proves:
  - the four plans' limits are the spec's tables (Starter 1 funnel / 8 stages / 10 fields / 500 leads, up to Pro 10 / 12 / 30 / 50,000);
  - a field two stages share is counted once;
  - the stage or field that takes a funnel past the plan is refused, one already there is not;
  - a funnel already over the plan can be renamed and shrunk, never grown;
  - a stored time rule stays on a plan without them; a new or changed one is refused;
  - an automatic hand-off (stage behaviour, stuck playbook, funnel rule) is refused on a plan without them, and a rule stored before a downgrade can stay or be removed.
- Command: `cd shared/schemas && npx vitest run src/leads.test.ts --config /dev/null -t "funnelLimitProblems|funnelFieldCount|DEFAULT_LEAD_LIMITS"` → 8 passed.

## 2. Leads plan limits: read from the pack, with the spec's table as fallback

- Test Focus: configuration. Covered Component: `backend/api/src/modules/config/config.resolve.ts` — `resolveLeadLimits`. Mocked Services: None.
- Proves:
  - a pricing version published before the limits existed gives each tier the spec's row, Volume included when it has no pack;
  - once a pack (or the trial block) carries limits, those are used.
- Command: `cd backend/api && npx vitest run src/modules/config/config.resolve.test.ts -t "resolveLeadLimits"` → 2 passed.

## 3. Leads plan limits: funnels, stages, fields, time rules and hand-offs through the API

- Test Focus: API. Covered Component: `backend/api/src/modules/leads/funnels.service.ts`. Mocked Services: Database (real Postgres and Redis).
- Proves:
  - `GET /funnels` answers the plan's limits and what is used, and the default funnel fits Starter;
  - a second funnel on Starter is `400 PLAN_LIMIT` and creates nothing; Growth takes a second and refuses a third;
  - two funnels created at the same moment with room for one: one is created;
  - the 9th stage and the 11th field on Starter are refused; a field key the funnel already has is not counted twice;
  - the default funnel's own time rule stays on Starter, a new or changed one and every automatic hand-off is refused, clearing one is allowed;
  - after a downgrade from Pro to Starter the very next request has Starter's limits: both funnels, nine stages and the hand-off rule stay editable, and nothing grows.
- Command: `pnpm --filter @portal/api test:e2e test/d26-funnels.e2e.test.ts -t "plan limits"` → 6 passed.
- By hand: `pnpm --filter @portal/api leads:plan <workspace_id> starter`, then in the D26 Postman collection run C1 (`POST /funnels`): `400 PLAN_LIMIT`. Set `pro` again before running the rest.

## 4. Leads plan limits: leads stored

- Test Focus: API. Covered Component: `backend/api/src/modules/leads/leads.service.ts` — `assertRoom`. Mocked Services: Database.
- Proves:
  - the 501st lead on Starter is `400 PLAN_LIMIT` and is not stored; closed leads count; deleting a lead frees a place;
  - a hand-off that would store one lead too many is refused, and in bulk each such lead comes back in `skipped` with `PLAN_LIMIT`.
- Command: `pnpm --filter @portal/api test:e2e test/d27-leads.e2e.test.ts -t "leads stored"` → 2 passed.

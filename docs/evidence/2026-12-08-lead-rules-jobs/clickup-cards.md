# QA cards to file: time rules and hand-offs (CRM §5.4, §5.5, §5.7, §14.5; ADR 0053 §15)

**Filed in ClickUp "Unit Testing" on 9 Dec 2026** (tag `adr-0053`). Do not file again.

Not filed yet. List "Unit Testing" (`1300240000010014`), tag `adr-0053`, Test Framework
Vitest. All ran green on 8 Dec 2026. The code is not committed yet, so no commit is named.

## 1. When a time rule is due and which hand-off rule fits

- Test Focus: business rule. Covered Component: `shared/schemas/src/lead-rules.ts`
  (`fieldInstant`, `timeRuleDue`, `dueHandoffRule`, `ruleTaskTitle`). Mocked Services: none.
- Proves:
  - a date alone is the start of that day in the workspace's time zone, and a time with no
    zone is the workspace's clock, in summer and in winter;
  - words ("Friday at 3"), numbers and dates that do not exist are never read as a date;
  - a hand-off rule fits a closed lead only once its days have passed, only for the lost
    reasons it names, and the first fitting rule wins;
  - an open or parked lead never fits a hand-off rule.
- Command: `cd shared/schemas && npx vitest run src/lead-rules.test.ts --config /dev/null` → 12 passed.

## 2. The hourly time-rules job

- Test Focus: scheduled job. Covered Component:
  `backend/api/src/modules/leads/lead-rules.service.ts` (`runTimeRules`). Mocked Services:
  none; real Postgres and Redis.
- Proves:
  - a task is created once the field's time plus the rule's hours has passed, and a second
    run creates none; a new date on the card creates a new task;
  - a "move" rule moves the lead to the named open stage with a history row, once, and
    clears its stuck flag; it never moves a lead to Won, Lost or a stage that is gone;
  - on Starter the rule stays saved and nothing runs; after an upgrade it runs;
  - a workspace with Leads off and a parked lead are left alone.
- Command: `pnpm --filter @portal/api test:e2e test/d30-lead-rules.e2e.test.ts` → 13 passed
  (with card 3).

## 3. The daily hand-offs job

- Test Focus: scheduled job. Covered Component: `lead-rules.service.ts` (`runHandoffs`),
  `lead-handoff.ts`. Mocked Services: none.
- Proves:
  - a lost lead is handed to the rule's funnel after its days: one new lead for the same
    person, linked to the old one, with consent and card details carried over; a second
    run makes none;
  - the new lead starts at the rule's stage when it names an open one, else at the target
    funnel's entry stage;
  - no hand-off for a do-not-call person, for a person already live in the target funnel,
    into an archived funnel, or for a lead that already came back into its own funnel;
  - on Starter nothing is handed off; at the plan's stored-leads limit nothing is handed
    off, and it goes through once there is room;
  - a stuck lead whose stage says "hand off after N days" is handed off once the days pass;
    the old lead stays open at its stage and is no longer called; a lead moved by hand
    since the flag is not handed off.
- Command: as card 2.

## 4. Schedules registered

- Test Focus: configuration. Covered Component: `backend/api/src/modules/jobs/jobs.constants.ts`.
- Proves: `time-rules` and `handoffs` are live schedules with a lock that outlives one tick.
- Command: `pnpm --filter @portal/api test src/modules/jobs/jobs.test.ts` → 23 passed.

## 5. By hand

1. Growth workspace, Leads on. In the builder, Appointment stage: the time rule shows no
   "Saved, not running yet" notice; "Move to" lists open stages only.
2. Settings tab: hand-off rules show no notice.
3. A stage whose call behaviour is "Hand off" still shows the notice, with the new wording.

Not exercised by hand on 8 Dec: steps 1 to 3 (types, lint and the three-language copy test pass).

## Manual QA, 8 Dec 2026 (local stack: issuer 9999, API 4001, export 3005)

Workspace "Postman Leads Check" on Growth. Five leads made through the API, both jobs run
once from the compiled build, then run again.

| Lead | Set up as | Expected | Seen |
| --- | --- | --- | --- |
| A | Appointment stage, `appointment_time` 3 h ago | one task, next action "task" | yes, timeline row by the system |
| B | Appointment stage, `appointment_time` "Friday at 3" | nothing | nothing |
| C | Lost, not now; rule Lost (not now) → other funnel, 0 days | new linked lead in the other funnel | yes, link "next", open at its entry stage |
| D | Lost, not interested | nothing | nothing |
| E | Lost, not now, on the do-not-call list | nothing | nothing |

Second run: 0 tasks, 0 hand-offs.

In Chrome: the time rule, the funnel's hand-off rules and a stuck rule's hand-off show no
"Saved, not running yet" notice; "Move to" lists open stages only; choosing "Hand off to
another funnel" as a stage's call behaviour shows the notice with the new wording.

Two copy defects found and fixed in the three languages:
- the time rule read "Act when a detail stays unknown … no budget after 48 hours", which is
  not what CRM §5.4 says or what runs. Now "Act a set time after a date on the card".
- the "hand off" call behaviour read "Hand to a person". Now "Hand off to another funnel".

Not checked by hand: Arabic and French on screen, 390 px, a "move" rule saved and run from
the screen (covered by the e2e), a stuck rule's hand-off (covered by the e2e).

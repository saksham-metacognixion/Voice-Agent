# QA cards to file: Funnels list and builder (CRM §10 C6, ADR 0053 §14)

**Filed in ClickUp "Unit Testing" on 9 Dec 2026** (tag `adr-0053`). Do not file again.

Not filed yet. List "Unit Testing" (`1300240000010014`), tag `adr-0053`, Test Framework
Vitest. All ran green on 8 Dec 2026. The code is not committed yet, so no commit is named.

## 1. Funnels list facts and the builder's stage actions (API)

- Test Focus: API. Covered Component: `backend/api/src/modules/leads/funnels.service.ts`
  (`facts`, `playbook`, `swapTerminal`, `deleteStage` with `move_to`). Mocked Services: none;
  real Postgres and Redis.
- Proves:
  - a funnel's answer carries its list count (archived lists left out), its agent with the
    published version (else the newest draft, marked draft) and its 30-day conversion; no
    lead entered answers no conversion, never 0 %;
  - a lead that reached Won and was reopened still counts as won;
  - the playbook preview lists the open stages in order with goal, exit criterion, details
    and must-not, and leaves Won and Lost out;
  - a stage holding leads is deleted only with `move_to`; each lead lands in the chosen
    stage with a history row, and a Won, Lost or foreign stage is refused as the target;
  - an open stage takes over as Won or Lost only while neither stage ever held a lead;
    otherwise `409 STAGE_HAS_HISTORY` with "This stage has lead history and cannot be
    changed. You can rename it instead." and nothing moved.
- Command: `pnpm --filter @portal/api test:e2e test/d26-funnels.e2e.test.ts` → 30 passed.

## 2. Agent playbook text

- Test Focus: business rule. Covered Component:
  `backend/api/src/modules/prompting/stage-playbook.ts`. Mocked Services: none.
- Proves: stages are numbered in order, each with its key, goal, exit criterion, details
  (required ones marked) and must-not; terminal stages are left out.
- Command: `pnpm --filter @portal/api test src/modules/prompting/stage-playbook.test.ts` → 2 passed.

## 3. Funnels screens: what a Save sends and what the plan allows

- Test Focus: UI logic. Covered Component: `frontend/web/src/dashboard/funnels-view.ts`.
  Mocked Services: none.
- Proves:
  - Save sends only the fields that changed, and an emptied text field is sent as cleared;
  - a stage with no name, goal or exit criterion, a half-filled time rule or a choice field
    with fewer than two choices blocks Save;
  - moving a stage by arrow or by drag gives the right order, and Won and Lost never move;
  - the stage and detail counters follow the plan's limits (a detail shared by two stages
    counts once);
  - "Publish agent" shows a warning only when stages changed after the agent's version;
  - the Won/Lost change is blocked on screen while either stage holds a lead.
- Command: `cd frontend/web && npx vitest run src/dashboard/funnels-view.test.ts --config /dev/null` → 13 passed.

## 4. Funnels copy in three languages and the stuck-leads notification

- Test Focus: UI copy. Covered Component: `frontend/web/src/i18n/messages/{en,ar,fr-CA}.json`,
  `src/dashboard/notifications-view.ts`. Mocked Services: none.
- Proves: every Funnels line exists in English, Arabic and French with the same
  placeholders and formats under each language's plural rules; a stuck-leads notification
  links to the funnels list.
- Command: `cd frontend/web && npx vitest run src/i18n/messages.test.ts src/dashboard/notifications-view.test.ts --config /dev/null` → 32 passed.

## 5. By hand (local stack: issuer 9999, API 4001, export 3005)

Turn the flag on (`pnpm --filter @portal/api leads:flag <workspace_id> on`), sign in as the
owner, open Leads in the sidebar.

1. The list shows each funnel with stages, lists, agent ("No agent yet" + "Create agent")
   and conversion ("–" with no leads). At the plan's funnel limit "New funnel" is disabled
   and a notice says why.
2. Open a funnel. Type a description on a stage: the stage card shows "Unsaved changes" and
   Save enables. Save shows "Funnel saved." Leaving with unsaved edits asks first.
3. Drag a stage, or use its arrows: the order changes; Won and Lost stay last.
4. "Preview agent playbook" opens the stage text. "Create agent" explains that outbound
   agents are not available yet.
5. Settings tab: entry stage, inbound toggle, duplicate rule, confidence slider, stuck
   defaults, hand-off rules with the "Saved, not running yet" notice.
6. At 390 px wide nothing scrolls sideways and the Save bar sits above the tab bar. In
   Arabic the page is right to left.

Checked on 8 Dec 2026 in Chrome: steps 1, 2, 4, 5 and 6, plus the Add stage dialog opening.
Not exercised by hand: drag (step 3), delete with move, the Won/Lost change and running
"Test with a transcript" (a model call, about 1 cent).

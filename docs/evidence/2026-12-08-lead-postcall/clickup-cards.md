# QA cards to file: the post-call job and a stage that hands off (CRM §5.4, §9, §14.4, §14.6, §15; ADR 0053 §16)

**Filed in ClickUp "Unit Testing" on 9 Dec 2026** (tag `adr-0053`). Do not file again.

Not filed. List "Unit Testing" (`1300240000010014`), tag `adr-0053`, Test Framework Vitest.
All ran green on 8 Dec 2026. The code is not committed yet, so no commit is named.

## 1. What the post-call job decides before it writes

- Test Focus: business rule. Covered Component:
  `backend/api/src/modules/leads/postcall.rules.ts` (`callSkipped`, `conversationHappened`,
  `otherParty`, `mergeCallFields`, `heldDecision`). Mocked Services: none.
- Proves:
  - a test call, a browser call, a declined call, a purged call and a call already processed
    are left alone;
  - a call counts as a conversation only when the caller has a turn in the transcript;
  - the other party is the caller on an inbound call and the person rung on an outbound one,
    and nobody when the caller ID is withheld or malformed;
  - a value a person typed on the card is never replaced by what a call suggested; a value
    from an earlier call is replaced only by one at least as sure; a confirmed value is never
    replaced by an unconfirmed one;
  - with auto-apply off a move waits for a person, and a do-not-call request never waits.
- Command: `cd backend/api && npx vitest run src/modules/leads/postcall.rules.test.ts` → 15 passed.

## 2. Whose call it is

- Test Focus: background job. Covered Component:
  `backend/api/src/modules/leads/lead-postcall.service.ts` (`process`, `leadFor`,
  `createFromInbound`). Mocked Services: the model (scripted provider); real Postgres and Redis.
- Proves:
  - a caller nobody knows becomes a lead at the default funnel's first stage, source
    "Inbound call", with no consent recorded, and the call is linked to the lead;
  - a caller who already has a live lead is matched to it and no second lead is made;
  - no lead is made for a withheld number, for a caller who never spoke, or when no funnel
    takes inbound callers, and the model is not asked;
  - a test call, a browser call, a declined call and a workspace with Leads off are skipped.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d31-lead-postcall.e2e.test.ts -t "whose call it is"` → 4 passed.

## 3. The decision: held, applied, replayed

- Test Focus: background job, exactly-once. Covered Component: `LeadPostcallService.process` /
  `write`. Mocked Services: the model (scripted provider).
- Proves:
  - with `leads_auto_apply` off the lead stays at its stage, is marked for review, and one
    review item holds the suggested stage with `held_by: auto_apply_off`;
  - with it on the lead moves, and the history row carries the caller's words as evidence;
  - the same call processed twice changes the lead once and asks the model once;
  - a stage passed on the way gets its own "skip" history row, the fields the caller stated go
    on the card, and a stage whose call behaviour is "task" makes one task;
  - a call nobody spoke on is on the timeline and is not a touch; a call for a closed lead is
    recorded and never read;
  - a move a person made while the call was being read wins: the call moves nothing.
- Command: `… test/d31-lead-postcall.e2e.test.ts -t "the decision"` → 8 passed.

## 4. A do-not-call request on a call

- Test Focus: compliance. Covered Component: `LeadPostcallService.recordDnc`. Mocked Services:
  the model (scripted provider).
- Proves: with auto-apply off, a caller who says "do not call me again" is closed as Lost with
  reason `dnc`, their number is on the workspace's do-not-call list, a withdrawn-consent record
  names the call, and the audit log has one `dnc.added` row.
- Command: `… test/d31-lead-postcall.e2e.test.ts -t "do-not-call request"` → 1 passed.

## 5. When the model cannot be asked

- Test Focus: failure handling. Covered Component: `LeadPostcallService.recordFailure`.
  Mocked Services: the model (scripted failure), the `pause_generation` switch.
- Proves:
  - the first attempt throws so the queue retries, and writes nothing on the card;
  - the last attempt writes "processing failed" on the timeline, marks the lead for review and
    leaves the call unprocessed, so a later replay reads it;
  - while generation is paused the model is not asked.
- Command: `… test/d31-lead-postcall.e2e.test.ts -t "cannot be asked"` → 2 passed.

## 6. A manual move closes the waiting suggestion

- Test Focus: API. Covered Component: `LeadsService.moveStage` (`PATCH /leads/:id/stage`).
  Mocked Services: the model (scripted provider).
- Proves: after a call left a suggestion in review, moving the lead by hand marks the review
  item overridden (who, and to which stage) and clears "needs review" on the lead.
- Command: `… test/d31-lead-postcall.e2e.test.ts -t "manual move closes"` → 1 passed.

## 7. Retention clears what a call left in Leads

- Test Focus: data retention (§17). Covered Component:
  `backend/api/src/modules/calls/call-retention.service.ts` (`purgeOne`). Mocked Services: the
  voice platform (fake gateway).
- Proves: once a call is past the workspace's retention, the evidence and reason on its stage
  history row, the payload of its timeline entries and its review item's suggestion are
  cleared; the rows themselves stay.
- Command: `… test/d31-lead-postcall.e2e.test.ts -t "retention"` → 1 passed.

## 8. A stage that hands its leads off: the setting

- Test Focus: API validation, plan limit. Covered Component:
  `backend/api/src/modules/leads/funnels.service.ts` (`assertHandoffTarget`, `stageData`),
  `shared/schemas/src/leads.ts` (`funnelLimitProblems`). Mocked Services: none.
- Proves:
  - "hand off" is refused (422, field `handoff_funnel_id`) with no target, with the stage's own
    funnel, and with another workspace's funnel; accepted with another active funnel;
  - changing the behaviour to anything else clears the target;
  - on a plan without hand-off rules it is refused with `PLAN_LIMIT`.
- Command: `… test/d31-lead-postcall.e2e.test.ts -t "needs another active funnel|plan without"` → 2 passed.

## 9. A stage that hands its leads off: the hand-off

- Test Focus: business rule, scheduled job. Covered Component:
  `backend/api/src/modules/leads/lead-rules.service.ts` (`handOffOnEntry`, `runStageHandoffs`).
  Mocked Services: the model (scripted provider).
- Proves:
  - a lead moved into the stage by hand gets one linked lead in the target funnel; the
    original stays open at the stage with calls paused; the daily job makes no second one;
  - a lead a call moved into the stage is handed off after the move;
  - the daily job hands off a lead already at the stage, once; on Starter it does nothing and
    after an upgrade it runs;
  - a person on the do-not-call list is never handed off.
- Command: `… test/d31-lead-postcall.e2e.test.ts -t "hands its leads off"` → 6 passed (with card 8's two).

## 10. The builder sends the hand-off target

- Test Focus: pure UI logic. Covered Component: `frontend/web/src/dashboard/funnels-view.ts`
  (`stagePatch`). Mocked Services: none.
- Proves: Save sends `handoff_funnel_id` with the behaviour, or on its own when only the target
  changed, and nothing when neither did.
- Command: `cd frontend/web && npx vitest run src/dashboard/funnels-view.test.ts --config /dev/null` → 14 passed.

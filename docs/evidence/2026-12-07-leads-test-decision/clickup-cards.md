# QA cards to file: Leads stage decision and "Test with a transcript" (CRM §5.6, C6, ADR 0053 §13)

**Filed in ClickUp "Unit Testing" on 9 Dec 2026** (tag `adr-0053`). Do not file again.

Not filed: the ClickUp daily limit was reached on 7 Dec 2026. List "Unit Testing"
(`1300240000010014`), tag `adr-0053`, Test Framework Vitest. Both ran green on 7 Dec 2026.
The code is not committed yet, so no commit is named.

## 1. Leads stage decision: what code makes of the model's suggestion

- Test Focus: business rule. Covered Component: `shared/schemas/src/lead-decision.ts` — `modelCallReading`, `quotedInTranscript`, `judgeDecision`, `testDecisionRequest`. Mocked Services: None.
- Proves:
  - a model answer with broken parts loses only those parts; one with no stage decision is refused;
  - a quote counts as evidence only when its words are in the transcript, and one word is not a quote;
  - an advance is applied when the stage's required fields are known (from the card or the call) and the confidence is at the funnel's threshold;
  - a required field still unknown keeps the lead at its stage;
  - below the threshold the move waits for a person;
  - stages are skipped only as far as their required fields were captured, and the move stops at the first stage that lacks one;
  - Won and a move back are never applied without a person, at any confidence;
  - a stage that is not in the funnel, or lies the wrong way, is no move;
  - Lost is applied with a listed reason and waits for a person without one;
  - a do-not-call request makes the lead Lost (`dnc`) whatever else was decided;
  - a call nobody answered decides nothing and writes no field;
  - a quote nobody said is dropped, and with none left a person looks;
  - only the funnel's own fields are kept, in their type, and a weak one is marked unconfirmed.
- Command: `cd shared/schemas && npx vitest run src/lead-decision.test.ts --config /dev/null` → 18 passed.

## 2. Leads "Test with a transcript": the route

- Test Focus: API. Covered Component: `backend/api/src/modules/leads/test-decision.service.ts`. Mocked Services: the generation model (the scripted provider); real Postgres and Redis.
- Proves:
  - a pasted transcript and a stage answer the decision, the caller's words as evidence and the funnel's threshold; no lead, review item or ledger row is written;
  - an advance the model asked for is held back when a required field was not captured, and the answer says which fields;
  - the model's field updates are kept only when they are the funnel's, a made-up quote is dropped, and a skip stops where the fields run out;
  - "do not call" in the transcript is a Lost lead with reason `dnc`;
  - a half-broken model answer still gives an answer; one that is not JSON is a 503 that names no provider;
  - `403 LEADS_DISABLED` with the flag off; an editor may, a viewer may not; an unverified email is refused;
  - Won, Lost and another funnel's stage are refused on `stage_id`; a transcript under 20 or over 30,000 characters is refused; another workspace's funnel is a 404; none of these reaches the model;
  - refused under `pause_generation` and for a paused workspace, before any model call;
  - twenty an hour per workspace, and a failed read does not use one up.
- Command: `pnpm --filter @portal/api test:e2e test/d29-test-decision.e2e.test.ts` → 10 passed.
- By hand (local, `GENERATION_PROVIDER` unset so the real model answers, about 1 cent a request): turn the flag on (`pnpm --filter @portal/api leads:flag <workspace_id> on`), `GET /funnels`, then `POST /funnels/<funnel id>/test-decision` with `{"transcript": "Agent: Hi, is this Maria?\nUser: Yes, this is Maria. We want a new kitchen.", "stage_id": "<id of the New stage>"}`. Expect 200 with `decision.decision = "advance"` or `"stay"`, and every string in `decision.evidence` present in the transcript.
- Real-model run on 7 Dec 2026 (`pnpm --filter @portal/api verify:test-decision`, six fictional calls, about 6 cents): budget and timeline stated → advance to Qualified, applied; everything on a first call → advance to Qualified with both skipped stages; "we hired someone else" → Lost `chose_competitor`; "do not call me again" → Lost `dnc`; nothing stated → stay; voicemail → nothing decided.

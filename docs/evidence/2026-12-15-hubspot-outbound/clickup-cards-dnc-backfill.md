# QA cards: do-not-call to HubSpot and earlier leads (ADR 0055 addendum, 15 Dec)

Filed 15 Dec 2026 (three cards: 14yhyvnff4t, 14yhyvnff4u, 14yhyvnff4v, status "tests passing"). List "Unit Testing" (`1300240000010014`), tag `adr-0055`, Test Framework Vitest.
All ran green on 15 Dec 2026. The code is not committed yet, so no commit is named.
The e2e file needs Postgres, Redis and the seed (`pnpm infra:up && pnpm db:deploy && pnpm db:seed`).
HubSpot is substituted at the HTTP boundary (`test/hubspot-fixtures.ts`); the real gateway runs.

## 1. Do-not-call reaches the HubSpot contact

- Test Focus: outbox and delivery. Covered Component: trigger `dnc_entries_integration_delivery`
  (migration `20261215120000_integration_dnc_backfill`), `IntegrationDeliveryService.sendDnc`,
  `dncProperties` in `hubspot-contact.ts`. Mocked Services: HubSpot (HTTP fake).
- Proves:
  - putting a lead on the do-not-call list writes one send, and the contact's "Oraly do not
    call" field becomes true; taking the number off makes it false; no second contact is made;
  - a number added and removed before anything was sent ends false, whatever the order;
  - a contact the business already had is found by email and marked, and its own fields are kept;
  - a lead with no HubSpot contact gets none made (`skipped`, reason `no_contact`);
  - nothing is written while the automation is off, for a number no lead has, or for another
    workspace's lead with the same number;
  - with the automation on, a newly created contact already carries the field.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "do-not-call reaches HubSpot"` → 4 passed.
- Manual QA: Settings → Integrations → HubSpot, switch on "Do not call to HubSpot contact",
  open a lead that is already in HubSpot, press "Do not call"; within about a minute the
  contact in HubSpot shows "Oraly do not call: Yes".

## 2. Sending the leads from before the connection

- Test Focus: API route. Covered Component: `HubSpotBackfillService.status` / `.start`
  (`GET|POST /integrations/hubspot/backfill`). Mocked Services: HubSpot (HTTP fake).
- Proves:
  - leads made before HubSpot was connected are counted; the request is refused until the
    account is connected and "New lead to HubSpot contact" is on;
  - one press queues each lead once, a second press queues nothing, one audit entry;
  - each becomes a contact carrying the stage the lead is at now;
  - 251 leads are spread 100 a minute (100, 100, 51);
  - lost, deleted and already linked leads are left out; another workspace sees none of them.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "leads from before the connection"` → 3 passed.
- Manual QA: with leads that are not in HubSpot, the HubSpot panel says "N leads are not in
  HubSpot yet." and offers "Send them to HubSpot"; the dialog says how long it takes; after
  Send the line reads "Sending N earlier leads to HubSpot." and counts down.

## 3. What the HubSpot panel says about earlier leads

- Test Focus: view logic. Covered Component: `backfillPanel()` in
  `frontend/web/src/dashboard/automations-view.ts`. Mocked Services: None.
- Proves: nothing is shown before the answer, without a connection or with nothing to send; a
  request in progress is shown first; the automation is asked for before the button is offered;
  the time is whole minutes; over 5,000 leads only the first 5,000 are offered.
- Command: `cd frontend/web && npx vitest run src/dashboard/automations-view.test.ts -t backfillPanel` → 4 passed.

## 4. Earlier leads after the review: one contact per person, an honest count, who may ask

Filed 15 Dec 2026 after the code review (14yhyvnffnu, status "tests passing"). Card 2's command now reports 6 passed.

- Test Focus: API route and delivery. Covered Component: `HubSpotBackfillService` (`ELIGIBLE`, the
  `sending` count), `IntegrationDeliveryService.sharedContact` and the paced-row rule in
  `sendForLead`. Mocked Services: HubSpot (HTTP fake).
- Proves:
  - a lead with nothing to send, and a lead HubSpot refused as invalid, are neither counted nor queued;
  - a new lead waiting to be sent by its own automation is not shown as "sending earlier leads";
  - two leads of one person (after a hand-off) are queued 5 minutes apart and end on one HubSpot
    contact, the second without a search;
  - a do-not-call change on a lead whose earlier-lead send has a later slot sends both at once,
    the earlier one first;
  - an editor is refused on both routes; the request is refused without Leads or on a plan
    without integrations, and writes nothing;
  - two people pressing at the same moment queue each lead once.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "leads from before the connection"` → 6 passed (whole file: 34).
- Manual QA: hand a lead off to a second funnel before connecting HubSpot, connect, switch on
  "New lead to HubSpot contact" and press "Send them to HubSpot"; after about six minutes
  HubSpot has one contact for that person, not two. While an ordinary lead is waiting on a
  retry, the panel still offers the button.

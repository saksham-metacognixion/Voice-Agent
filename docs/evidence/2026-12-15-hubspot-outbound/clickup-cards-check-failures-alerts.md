# QA cards: a proved connection, the failed sends and ops alerts (ADR 0055 addendum, 15 Dec)

Filed 15 Dec 2026 in "Unit Testing" (`1300240000010014`), tag `adr-0055`, status "tests passing",
Test Framework Vitest. All ran green on 15 Dec 2026. The code is not committed yet.
The portal does not show "checking" or the failures list yet, so the manual steps are through the API.

| Card | Id | Test | Result |
| --- | --- | --- | --- |
| HubSpot: a connection is proved before an automation reads running | 14yhyvnffx0 | `test/d36-hubspot-deliveries.e2e.test.ts -t "a connection is proved"`; `shared/schemas/src/integrations.test.ts` | 5 passed; 4 passed |
| HubSpot: the sends that did not go through, listed for the owner | 14yhyvnffx2 | `test/d36-hubspot-deliveries.e2e.test.ts -t "the sends that did not go through"` | 3 passed |
| HubSpot: operations are told when sends keep failing | 14yhyvnffx3 | `src/modules/integrations/integration-alerts.test.ts`; `test/d36-hubspot-deliveries.e2e.test.ts -t "what operations are told"` | 6 passed; 2 passed |

Whole e2e file: 44 passed. The 14 earlier `adr-0055` cards (catalogue, connecting, sending,
failures, console tab, do-not-call, earlier leads) were already filed.

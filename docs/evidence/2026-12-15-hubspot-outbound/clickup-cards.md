# QA cards: HubSpot outbound sync (ADR 0055 §3 to §8)

Filed 15 Dec 2026 (ten cards, 14yhyvnfetc to 14yhyvnfetr, status "tests passing"). List "Unit Testing" (`1300240000010014`), tag `adr-0055`, Test Framework Vitest.
All ran green on 15 Dec 2026. The code is not committed yet, so no commit is named.
The e2e files need Postgres, Redis and the seed (`pnpm infra:up && pnpm db:deploy && pnpm db:seed`).
HubSpot is substituted at the HTTP boundary (`test/hubspot-fixtures.ts`); the real gateway runs.

## 1. The automations catalogue and its switch

- Test Focus: API route. Covered Component:
  `backend/api/src/modules/integrations/automations.service.ts`
  (`GET /automations`, `PUT /automations/:id`). Mocked Services: none; real Postgres and Redis.
- Proves:
  - the seeded automations are listed in order, all off; one staff switched off is not listed
    and cannot be turned on;
  - switching on writes one row and one audit entry however often it is repeated, and two
    requests at once still make one of each;
  - switching on needs the plan and the flag, switching off is never refused;
  - with integrations on and Leads off, call automations are offered and lead ones are not;
  - owner and admin only; one workspace's switch changes nothing for another.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d34-automations.e2e.test.ts` → 10 passed.

## 2. Connecting a HubSpot account

- Test Focus: OAuth connection. Covered Component:
  `backend/api/src/modules/integrations/hubspot-connection.service.ts` (`startConnect`,
  `finishConnect`, `disconnect`), `hubspot.gateway.ts`. Mocked Services: HubSpot (HTTP fake).
- Proves:
  - the owner is sent to HubSpot asking for exactly the four permissions;
  - the redirect back stores an active connection with the refresh token encrypted at rest;
  - no token and no client secret is ever in a URL;
  - the redirect works once, and only in the browser that started it;
  - a cancelled consent, a grant missing a permission, an outage and an answer with no refresh
    token each store nothing; a failed second attempt leaves a working connection untouched;
  - connecting another account replaces the first and deletes its token at HubSpot;
  - disconnecting deletes our copy even when HubSpot cannot be told, and is audited;
  - a plan without integrations or a workspace without Leads is refused before anything is
    stored; owner and admin only; one workspace cannot reach another's connection.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d35-hubspot-connection.e2e.test.ts` → 27 passed.

## 3. A fresh access token

- Test Focus: token handling. Covered Component:
  `hubspot-connection.service.ts` (`accessFor`). Mocked Services: HubSpot (HTTP fake).
- Proves:
  - an active connection is handed a token; a new refresh token from HubSpot replaces the
    stored one;
  - the app removed in HubSpot marks the connection "needs reconnect" once;
  - an outage is read as an outage, never as a lost grant.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d35-hubspot-connection.e2e.test.ts -t "a fresh access token"` → 5 passed.

## 4. A lead reaches HubSpot and its stage follows it (exit check)

- Test Focus: background job. Covered Component:
  `backend/api/src/modules/integrations/integration-delivery.service.ts` (`sendForLead`),
  the `stage_history_integration_delivery` trigger. Mocked Services: HubSpot (HTTP fake).
- Proves:
  - a new lead becomes one HubSpot contact with the five `oraly_*` properties, and its stage
    change is written onto the same contact;
  - the automations read "running" with what was sent in the last 7 days;
  - no row is written without a connection, for an automation that is off, or in another
    workspace;
  - a settled row is never sent again.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "exit check|when a row is written|sends a settled row"` → 5 passed.

## 5. Matching a lead to a contact the business already has

- Test Focus: business rule. Covered Component: `integration-delivery.service.ts` (`sendRow`),
  `hubspot-contact.ts` (`contactLookup`, `fillEmpty`). Mocked Services: HubSpot (HTTP fake).
- Proves:
  - one contact with the lead's email is updated and none of its own fields is overwritten;
  - a contact is found by phone however HubSpot holds the number;
  - a lead with only a phone number becomes a contact, is searched for by the E.164 and the
    national number, and is found by that number again when the link is lost;
  - several matches change nothing and the row says "ambiguous";
  - a linked contact deleted in HubSpot is looked for again and made again.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "matching a lead"` → 5 passed.
- Also: `cd backend/api && npx vitest run src/modules/integrations/hubspot-contact.test.ts` → 6 passed.
- Against HubSpot itself (dev only, not for CI): `pnpm --filter @portal/api verify:hubspot` → a phone-only lead
  became a contact and was found again by its number on 15 Dec; the script removes both.

## 6. When HubSpot does not take a write

- Test Focus: retry and failure handling. Covered Component: `integration-delivery.service.ts`
  (`afterError`, `settle`, `postpone`). Mocked Services: HubSpot (HTTP fake).
- Proves:
  - a 503 leaves the row waiting and keeps a later event of the same lead behind it;
  - a 429 waits as long as HubSpot asks;
  - the eighth failed try gives up; a 403 fails at once and the automation reads "failing";
  - a row older than seven days is written off;
  - rows wait while HubSpot refuses our access and go out after a reconnect; a disconnect
    skips what is left and forgets that account's contacts;
  - a row is skipped when the automation was switched off, the plan lost integrations or the
    lead was deleted.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "does not take a write|connection is lost|what stops a row"` → 12 passed (the five of card 7 among them).

## 7. What a failed try met (15 Dec)

- Test Focus: diagnostics, privacy. Covered Component: `integration-delivery.service.ts`
  (`diagnose`), `hubspot.gateway.ts` (`errorWords`), columns `last_step`, `last_status`,
  `last_error`, `last_attempt_at`. Mocked Services: HubSpot (HTTP fake).
- Proves:
  - a failed try records the request, the HTTP status and the time, and a row sent on the
    second try still says what the first one met;
  - a daily rate limit reads `RATE_LIMIT/DAILY`; a timeout reads `timeout` and a dropped
    connection its socket code, both with no status;
  - a failed token refresh is recorded as `refresh` with its status, and no contact request
    is made;
  - HubSpot's category is kept and its message is not: a message holding the lead's email and
    phone number leaves neither on the row;
  - only single machine words pass the filter; an error of our own is named by its kind.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "no answer apart|access token that could not|none of its message|waits and tries again|429"` → 5 passed.
- Also: `cd backend/api && npx vitest run src/modules/integrations/hubspot-errors.test.ts` → 5 passed.

## 8. The portal's Integrations tab

- Test Focus: view logic. Covered Component: `frontend/web/src/dashboard/automations-view.ts`
  (`appGroups`, `connectionPanel`, `rowNotice`, `integrationReturn`),
  `shared/schemas/src/integrations.ts` (`integrationGate`). Mocked Services: none.
- Proves: one card per app; the panel's state for each connection state; each row's notice
  (connect the app, reconnect, failing, what was sent); HubSpot's return read once from the
  URL; which flag an event needs.
- Command: `cd frontend/web && npx vitest run src/dashboard/automations-view.test.ts` → 9 passed;
  `cd shared/schemas && npx vitest run src/integrations.test.ts` → 7 passed.

## 9. What the customer is told about a failing automation (15 Dec)

- Test Focus: customer copy, privacy. Covered Component: `shared/schemas/src/integrations.ts`
  (`deliveryFailureKindOf`), `automations.service.ts` (`last_failure`),
  `automations-card.tsx` (`statusFailingBecause.*`). Mocked Services: HubSpot (HTTP fake).
- Proves:
  - a failed send is turned into one of five kinds (limit reached, permission missing, refused,
    could not be reached, waited too long) and an unknown cause into none;
  - `GET /automations` answers the kind only while the automation reads failing, and null
    once a later send goes through;
  - the sentence exists in English, Arabic and Canadian French.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "kind of cause"` → 1 passed;
  `cd shared/schemas && npx vitest run src/integrations.test.ts` → 7 passed;
  `cd frontend/web && npx vitest run src/i18n/messages.test.ts`.

## 10. The console's Integrations tab on a customer (15 Dec)

- Test Focus: staff read, access, privacy. Covered Component: `admin-integrations.service.ts`,
  routes `GET /admin/customers/:id/integrations` and `/integration-deliveries`,
  `frontend/admin/src/lib/integration-deliveries.ts`. Mocked Services: HubSpot (HTTP fake).
- Proves:
  - staff read the connection, the switches and each send with the request, HTTP status and
    cause of its last failed try; the status filter narrows the list;
  - HubSpot's message (an email address in the test) is in neither answer;
  - a customer's token is refused on both routes (401);
  - a refused request counts as one try;
  - the labels: each status, each reason in words, "Contact search · HTTP 403 · MISSING_SCOPES".
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d36-hubspot-deliveries.e2e.test.ts -t "shows staff|staff routes from a customer|refuses outright"` → 3 passed;
  `cd frontend/admin && npx vitest run src/lib/integration-deliveries.test.ts` → 4 passed.
- By hand: console → Customers → a customer → Integrations. Check the three empty states
  (no app, no switch, no sends), the filter, and dark theme.


# QA cards: sending a lead to Zoho CRM (ADR 0056, 18 Dec)

Not filed yet: drafted on 18 Dec 2026.
List "Unit Testing" (`1300240000010014`), tag `adr-0056`, Test Framework Vitest.
All ran green on 18 Dec 2026. The code is not committed yet, so no commit is named.
The e2e file needs Postgres, Redis and the migrations (`pnpm infra:up && pnpm db:deploy && pnpm db:seed`).
Zoho is substituted at the HTTP boundary (`test/zoho-fixtures.ts`); the real gateway runs.
Manual QA needs a Zoho CRM account connected after 18 Dec (the search permission is new).

`E2E` below stands for `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d41-zoho-deliveries.e2e.test.ts`.

## 1. A new lead reaches Zoho and its stage follows it

- Test Focus: background job. Covered Component: `ZohoDeliverySender`, `IntegrationDeliveryService.sendForLead`,
  migration `20261218120000_integration_zoho_deliveries`. Mocked Services: Zoho (HTTP fake).
- Proves:
  - a new lead becomes one Zoho lead with its name, email, phone and our five fields;
  - a stage change is written onto the same Zoho lead, never a second one;
  - both automations read as running, with what was sent in the last 7 days;
  - no token is ever in an address, and our fields are written under the account's own names for them.
- Command: `E2E -t "exit check"` → 3 passed.

## 2. When a send is queued

- Test Focus: business rules. Covered Component: the outbox triggers (`provider = zoho`), `IntegrationDeliveryService`.
  Mocked Services: Zoho and HubSpot (HTTP fakes).
- Proves:
  - nothing is queued without a Zoho connection or with the automation off;
  - a workspace with HubSpot and Zoho both connected sends one lead to each;
  - HubSpot failing does not hold back the send to Zoho, and HubSpot's goes through on its retry.
- Command: `E2E -t "when a row is written"` → 2 passed.

## 3. Matching a lead the business already has in Zoho

- Test Focus: business rules. Covered Component: `ZohoGateway.findLeads`, `zohoMatches`, `zohoFillEmpty`,
  `zohoNewLeadFields` (`zoho-lead.ts`). Mocked Services: Zoho (HTTP fake, with Zoho's loose search).
- Proves:
  - one lead with the same email is updated, and none of the fields the business filled is overwritten;
  - a Zoho lead whose email only contains ours is not taken for the person;
  - a lead is found by phone whether the number was typed with spaces, brackets or no country code;
  - a caller known only by a number gets a lead named by that number (Zoho refuses a lead with no last name);
  - several matches change nothing and the send is reported as ambiguous;
  - when Zoho says the email already belongs to a lead its search had not shown, that lead is used and no second one is made;
  - a linked lead deleted in Zoho is looked for again and made again;
  - a linked lead the business converted to a contact gets no more writes and no new lead;
  - two leads of one person go to one Zoho lead.
- Command: `E2E -t "matching a lead"` → 9 passed; `cd backend/api && npx vitest run src/modules/integrations/zoho-lead.test.ts` → 9 passed.

## 4. A Zoho account that cannot have custom fields

- Test Focus: failure handling. Covered Component: `ZohoGateway.ensureLeadFields`, `ZohoConnectionService.fieldsFor`.
  Mocked Services: Zoho (HTTP fake refusing new fields).
- Proves: the new lead still arrives with name, email and phone; a stage change is skipped with the reason `fields_unavailable`.
- Command: `E2E -t "cannot have our fields"` → 1 passed.

## 5. Zoho not taking a write

- Test Focus: failure handling. Covered Component: `ZohoDeliverySender.failure`, `refusalOf`, `deliveryFailureKindOf`.
  Mocked Services: Zoho (HTTP fake).
- Proves:
  - a 5xx waits and is tried again, and a later event of the lead stays behind the earlier one;
  - Zoho's request limit is waited out for as long as it says;
  - a token Zoho stopped honouring is replaced once and the next try goes through;
  - a request with no answer is told apart from one Zoho refused; Zoho's code is kept and none of its message;
  - a grant lacking a permission is shown to the customer as a permission problem.
- Command: `E2E -t "does not take a write"` → 5 passed.

## 6. A lost connection, a disconnect, and what stops a queued send

- Test Focus: state handling. Covered Component: `ZohoConnectionService.finishConnect` / `.disconnect`, `IntegrationDeliveryService`.
  Mocked Services: Zoho (HTTP fake).
- Proves:
  - sends wait while Zoho refuses our access and go out after a reconnect;
  - after a disconnect what is left is skipped, the links to that account's leads are deleted, and another account is matched afresh;
  - a queued send is skipped when the automation was switched off, the plan lost integrations, or the lead was deleted.
- Command: `E2E -t "connection is lost"` → 2 passed; `E2E -t "what stops a row"` → 1 passed.

## 7. A connection is proved before an automation reads "running"

- Test Focus: background job. Covered Component: `ZohoConnectionService.verify`, the `integration-check` job (`provider: zoho`).
  Mocked Services: Zoho (HTTP fake).
- Proves:
  - connecting checks the account, makes our fields and writes no lead;
  - a failed check still connects, reads "checking", then "failing" with the cause, and the first lead that arrives proves it;
  - nothing is checked for a workspace with no Zoho connection.
- Command: `E2E -t "proved before"` → 3 passed.

## 8. HubSpot is unchanged

- Test Focus: regression. Covered Component: `HubSpotDeliverySender`, the shared `IntegrationDeliveryService`.
- Proves: every HubSpot suite passes as before the Zoho sender was added.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d34-automations.e2e.test.ts test/d35-hubspot-connection.e2e.test.ts test/d36-hubspot-deliveries.e2e.test.ts test/d37-hubspot-import.e2e.test.ts test/d40-zoho-connection.e2e.test.ts` → 155 passed.

## 9. The Zoho panel in Settings → Integrations

- Test Focus: view logic and copy. Covered Component: `ZohoPanel`, `DisconnectZoho`, `useConnectReturn`
  (`automations-card.tsx`), `zohoReturn` (`automations-view.ts`), the `zoho` copy in en, ar and fr-CA.
- Proves:
  - Zoho's return outcomes are read from the address, including "this account has no Zoho CRM", and nothing else is;
  - Zoho's connection is found from the catalogue's app name;
  - every Zoho line exists in the three languages with the same placeholders and tags.
- Command: `cd frontend/web && npx vitest run --config /dev/null src/dashboard/automations-view.test.ts src/i18n/messages.test.ts` → 48 passed.
- Manual QA (the developer clicked these through on 18 Dec against a local stack, and connected one real Zoho account):
  1. Settings → Integrations → Zoho shows "Zoho CRM is not connected" and "Connect Zoho CRM".
  2. Connect, approve at Zoho: back on the page with "Zoho CRM is connected" and the account's name.
  3. Cancel at Zoho instead: "You cancelled at Zoho, so nothing was connected."
  4. Switch "New lead to Zoho CRM lead" on, create a lead: it appears in Zoho's Leads within about a minute with the five Oraly fields.
  5. Move the lead a stage: the same Zoho lead shows the new stage.
  6. Disconnect: the dialog names the account; afterwards the panel offers Connect again.
  7. Repeat 1 and 6 in Arabic (right to left) and French, and at 390 px width.

## Card 10: Zoho, leads from before the connection

- Where: Settings → Integrations → Zoho, section under the connected account.
- Automated: `test/d41-zoho-deliveries.e2e.test.ts`, "leads from before the Zoho connection" (2).
- Manual QA: with leads created before connecting, the section shows how many are not in Zoho CRM yet. With "New lead to Zoho CRM lead" off it asks to switch it on. "Send them to Zoho CRM" asks to confirm, then the count goes down and the leads appear in Zoho's Leads. A second press sends nothing twice. Check en, ar, fr-CA.

## Card 11: Zoho, do-not-call

- Where: Settings → Integrations → Zoho → "Do not call to Zoho CRM lead".
- Automated: same file, "do-not-call reaches the Zoho lead" (3).
- Manual QA: switch the automation on, mark a sent lead "do not call" in Oraly: within a minute or two the Zoho lead's "Oraly Do Not Call" box is ticked. Remove the number from the list: the box clears. A lead Zoho does not hold creates nothing in Zoho.

## Card 12: Zoho, importing a view of leads (API)

- Test Focus: integration. Covered Component: `ZohoImportService`, `lead-import.ts`, `ZohoGateway.leadViews` / `viewLeads`.
- Proves:
  - every lead of the chosen view with a valid phone becomes an Oraly lead at the first stage, source Zoho, calling consent none, and nothing is written to Zoho;
  - a second import of the same view adds nobody twice;
  - leads outside the view and converted leads are not imported; no phone and an invalid phone are counted as skipped;
  - a person who is already a lead keeps everything typed in Oraly; only an empty name or email is filled;
  - a long view is read page by page, by Zoho's page token past 2,000 records, and stops cleanly when Zoho gives none;
  - refusals: view not found, unknown workflow, not connected, plan without integrations, an import already running, an account connected before the new permission;
  - a view deleted mid-way, Zoho not answering (retry carries on, last try closes), the plan's lead limit.
- Command: `pnpm --filter @portal/api test:e2e test/d42-zoho-import.e2e.test.ts` → 16 passed. HubSpot's import on the same shared rules: `test/d37-hubspot-import.e2e.test.ts` → 30 passed.

## Card 13: Zoho, "Import leads" in Settings → Integrations

- Where: Settings → Integrations → Zoho, under "leads from before the connection".
- Automated: `cd frontend/web && npx vitest run --config /dev/null` → 560 passed (copy parity in en, ar, fr-CA; the Zoho source badge in `leads-view.test.ts`).
- Manual QA (the developer ran 2 to 5 and 7 on 18 Dec against a local stack and one real Zoho account; 1 and 6 were not exercised):
  1. An account connected before 18 Dec shows "Connect Zoho CRM again to import leads"; after connecting again the button "Import leads" appears.
  2. The dialog lists the views of Zoho's Leads (All Leads, My Leads, ...). With one workflow it names it; with several it asks.
  3. Start: progress shows leads checked and imported so far; leaving the page does not stop it.
  4. Afterwards "Last import" shows imported / already in your leads / skipped with reasons, and "See your leads" opens the list, where the new leads carry a "Zoho CRM" badge and calling consent "none".
  5. Import the same view again: imported 0, already in your leads = the earlier count.
  6. A lead converted in Zoho is not imported. A lead with no phone is counted under "No phone number".
  7. Repeat 2 and 4 in Arabic and French, and at 390 px width.

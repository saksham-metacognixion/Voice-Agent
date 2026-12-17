# QA cards: bringing a HubSpot list's contacts in as leads (ADR 0055 inbound, 17 Dec)

Filed on 17 Dec 2026 (tasks 14yhyvnfmad to 14yhyvnfmaj, 14yhyvnfman to 14yhyvnfmat). List "Unit Testing" (`1300240000010014`), tag `adr-0055`, Test Framework Vitest.
All ran green on 17 Dec 2026. The code is not committed yet, so no commit is named.
The e2e file needs Postgres, Redis and the seed (`pnpm infra:up && pnpm db:deploy && pnpm db:seed`).
HubSpot is substituted at the HTTP boundary (`test/hubspot-fixtures.ts`); the real gateway runs.
Manual QA needs the HubSpot app uploaded with the `crm.lists.read` permission and the account connected again.

## 1. A HubSpot list's contacts become leads

- Test Focus: background job. Covered Component: `HubSpotImportService.start` / `.run`
  (`POST /integrations/hubspot/import`, job `integration-import`), table `integration_imports`
  (migration `20261217090000_integration_imports`). Mocked Services: HubSpot (HTTP fake).
- Proves:
  - each contact with a real phone number becomes one lead at the funnel's first stage, with
    its name and email, linked to its HubSpot contact;
  - the lead carries no consent (`consent_source: none`) and no consent record is written;
  - the lead's timeline says it was brought in from HubSpot and by which member;
  - a list longer than one page is read page by page and every contact arrives once.
- Command: `cd backend/api && npx vitest run --config vitest.e2e.config.ts test/d37-hubspot-import.e2e.test.ts -t "exit check"` → 2 passed; `-t "reads a list page by page"` → 1 passed.

## 2. Who is left out, and nobody comes in twice

- Test Focus: business rules. Covered Component: `HubSpotImportService.commitPage`,
  `hubspotContactPhones` (`@portal/schemas`). Mocked Services: HubSpot (HTTP fake).
- Proves:
  - a contact with no phone number, with a number that is not real, or one HubSpot no longer
    has is counted under its own reason and makes no lead;
  - a person who already has a lead in the funnel is left as they are and linked to the contact;
  - a second run of the same list makes no lead;
  - a person whose lead was closed as Lost is not brought back;
  - two contacts with one phone number are one person;
  - a person on the do-not-call list comes in and stays on the list.
- Command: `… test/d37-hubspot-import.e2e.test.ts -t "who is left out"` → 6 passed;
  `cd shared/schemas && npx vitest run src/integrations.test.ts` → 17 passed.

## 3. Caps, the plan and HubSpot not answering

- Test Focus: limits and failure handling. Covered Component: `HubSpotImportService.run`
  (`assertAllowed`, `patient`, `end`), `JobQueues.enqueueIntegrationImport`. Mocked Services:
  HubSpot (HTTP fake).
- Proves:
  - a run stops at the plan's lead count and says so; the people it stopped at come in on a
    later run once there is room;
  - a run that is going stops when the plan no longer includes integrations;
  - a rate limit is waited out and the run carries on;
  - a failed try is retried by the queue and reads nothing twice;
  - the queue's last try closes the run as failed and keeps the leads already in;
  - a list deleted in HubSpot, or an account disconnected mid-run, fails the run with its reason.
- Command: `… -t "a long list, the caps and the plan"` → 3 passed; `-t "when HubSpot does not answer"` → 4 passed.

## 4. The list picker and what a request is refused for

- Test Focus: API routes. Covered Component: `GET /integrations/hubspot/lists`,
  `GET|POST /integrations/hubspot/import`, `hubspotImportBlockOf` (`@portal/schemas`).
  Mocked Services: HubSpot (HTTP fake).
- Proves:
  - the picker answers the account's contact lists with their sizes and searches by name; a
    HubSpot outage is answered in our words;
  - only owners and admins may list or import;
  - an account connected before the lists permission is told to connect again
    (`INTEGRATION_PERMISSION_MISSING`); no account, or one that needs reconnecting, is refused;
  - Leads off, or a plan without integrations, is refused;
  - an unknown list, another workspace's funnel and a malformed request are refused;
  - one run at a time (`IMPORT_IN_PROGRESS`), and a run that stopped moving for 15 minutes is
    taken over;
  - a workspace sees only its own run (also the `integration_imports` row of
    `backend/db/test/rls.e2e.test.ts`).
- Command: `… -t "the list picker"` → 2 passed; `-t "what a request is refused for"` → 6 passed.

## 5. An imported lead is sent back to the contact it came from

- Test Focus: outbox and delivery. Covered Component: trigger
  `stage_history_integration_delivery`, `IntegrationDeliveryService.sendForLead` with a stored
  link. Mocked Services: HubSpot (HTTP fake).
- Proves: with the "new lead" automation on, the imported lead's send updates the HubSpot
  contact it came from and creates no second contact.
- Command: `… -t "with the \"new lead\" automation on"` → 1 passed.

## 6. The import screen and the leads list in the portal

- Test Focus: portal view logic. Covered Component: `importPanel`, `importPercent`,
  `importSummary`, `workflowChoice`, `chosenWorkflowId` (`src/dashboard/hubspot-import-view.ts`),
  `leadSource`, `leadName`, `leadPlace`, `hasCallingConsent` (`src/dashboard/leads-view.ts`),
  the three message catalogues. Mocked Services: none (pure functions).
- Proves:
  - the section shows nothing for an unusable account, "connect again" for an account connected
    before the lists permission, a running import before anything else, else the Import button
    with the last result;
  - one workflow is used without asking, several are offered with the default first and
    nothing starts until one is picked, none blocks the import;
  - skipped contacts are counted once with their reasons;
  - a lead from HubSpot, one made in Oraly and one with another source are told apart;
  - every new line exists in English, Arabic and Canadian French with the same placeholders.
- Command: `cd frontend/web && npx vitest run src/dashboard/hubspot-import-view.test.ts src/dashboard/leads-view.test.ts src/i18n/messages.test.ts` → 45 passed.
- Manual QA (once the app is uploaded): Settings → Integrations → HubSpot → Import contacts.
  Pick a list, start, watch the progress, read the summary, press "See your leads" and find the
  contacts marked HubSpot with calling consent "None". Import the same list again: nothing is
  added twice. Repeat at phone width and in Arabic and French.

---

## Card 7: Record calling consent on a lead

**List:** Unit Testing. **Area:** Leads. **Build:** 17 Dec (ADR 0053 §17).

**Before you start:** a workspace with Leads on, signed in as the owner. At least one lead with no calling consent (an imported HubSpot lead is ideal).

1. Open Leads. Each row shows "Record consent" (or "View consent" when consent is on record).
2. Press "Record consent" on a lead with a name. Expected: the name is filled in, the date is today, and the line "Recording consent does not start a call." is shown.
3. Press "Record consent" with nothing else filled in. Expected: "Choose how they agreed." and "Describe what they agreed to." appear, and nothing is saved.
4. Type a date in the future. Expected: "The date cannot be in the future."
5. Choose a date last week, "Agreed by phone", type what they agreed to, and save. Expected: a "Calling consent recorded" message; the row's Calling consent column shows "Agreed by phone" and the date.
6. Press "View consent". Expected: who agreed, the date, how, what they agreed to, and who recorded it and when.
7. Check that no call was placed: Calls shows no new call, and the wallet balance is unchanged.
8. If the same person has a lead in another workflow, check that lead still shows "None".
9. Sign in as a viewer. Expected: the Calling consent column is shown and there is no button.
10. Mark a lead do-not-call (API or Postman), then try to record consent on it. Expected: refused, "This number is on your do-not-call list."
11. Repeat steps 2 to 6 in French and in Arabic. Expected: the same meaning in each; Arabic reads right to left with the date field left to right.
12. Repeat step 2 on a phone-width screen (390 px). Expected: the form fits with no sideways scrolling.

## Card 8: Remove calling consent

**Before you start:** a lead with consent on record (card 7).

1. Press "View consent", then "Remove consent". Expected: a question, "Remove calling consent?", saying the earlier record stays in the history.
2. Press Back. Expected: the record is shown again and nothing changed.
3. Press "Remove consent" again, type a reason, confirm. Expected: "Calling consent removed"; the row shows "None" and "Record consent".
4. In the database (or ask a developer): `consent_records` for that lead holds the first row (`granted`) and a new one (`withdrawn`). Nothing was deleted.
5. Record consent on the same lead again. Expected: it works, and the history now has three rows.
6. Settings → Audit log (owner): rows for the consent being recorded and removed, without the evidence text.

## Card 9: Importing the same HubSpot list again

**Before you start:** a HubSpot list already imported once (cards 1 to 6).

1. In HubSpot, add an email or last name to a contact that had none. Change the first name of another contact that already had one. Change a third contact's phone number.
2. In Oraly, edit one imported lead: change its name, move it to another stage, add a tag. Record consent on another.
3. Import the same list again. Expected in the summary: Imported 0 (unless the list grew), "Already in your leads" with the count, and under it "Missing details filled in: 1".
4. The first contact's lead now has the email or last name. The second lead's first name is unchanged. The third lead's phone is unchanged, and no second lead was made for the new number unless that number is a different person in Oraly.
5. The lead edited in step 2 keeps its name, stage and tag. The lead with consent keeps it; every other imported lead still shows "None".
6. Import a third time. Expected: "Missing details filled in" is not shown (nothing was empty).
7. Clear a lead's email in Oraly (API), import again. Expected: the email is filled in again from HubSpot. This is the agreed behaviour.

## Card 10: Review calling consent heard on a call

**List:** Unit Testing. **Area:** Leads. **Build:** 17 Dec (ADR 0053 §18).

**Before you start:** a workspace with Leads on and the "consent suggestions" switch on (ask a developer: `leads:flag <workspace> on leads_consent_suggestions`). A lead with no calling consent, and a finished phone call with that lead in which the agent asked "May we call you back?" and the caller said yes.

1. Open Leads after the call has been processed. Expected: the lead's Calling consent column shows "None" with "Heard on a call" under it, and the button reads "Review consent".
2. Press "Review consent". Expected: the call's date and time, the caller's number, "Open the call", what the agent asked, what the caller said, and the line that confirming does not start a call.
3. Press "Open the call". Expected: the call's page opens with its transcript.
4. Press "Confirm consent". Expected: "Calling consent recorded"; the row shows "Agreed on a call" and the call's date.
5. Press "View consent". Expected: the question and the answer under "What they agreed to", and your name under "Recorded by".
6. Check that no call was placed: Calls shows no new call and the wallet balance is unchanged.
7. On a second lead with a suggestion, press "Not consent". Expected: "Suggestion dismissed"; the row shows "None" and "Record consent"; View consent is not offered.
8. On a third, press "Record by hand". Expected: the ordinary form opens.
9. Open the same suggestion in two tabs, confirm in one, then confirm in the other. Expected: the second says the suggestion is no longer open, and only one consent record exists.
10. Sign in as a viewer. Expected: "Heard on a call" is shown, there is no button.
11. Repeat steps 1 to 5 in French and in Arabic.
12. Repeat step 2 on a phone-width screen (390 px). Expected: the dialog fits with no sideways scrolling.

## Card 11: A suggestion never brings consent back

**Before you start:** as card 10, with a lead holding an unreviewed suggestion.

1. Mark the lead do-not-call. Expected: "Heard on a call" disappears and "Review consent" is gone.
2. On another lead: confirm a suggestion, then "Remove consent". Have the same person agree on a new call. Expected: a new suggestion appears for the new call only; the old one cannot be confirmed again.
3. A lead that already has consent takes a call in which the caller agrees again. Expected: no suggestion.
4. A call in which the caller says "do not call me again". Expected: no suggestion, the lead is Lost (do not call) and its consent reads "None".
5. A lead with consent on record is marked do-not-call. Expected: its consent reads "None", and the history holds the earlier record plus a removal.
6. Switch the "consent suggestions" switch off and repeat card 10's call. Expected: no suggestion.
7. After the call's transcript is deleted by retention (ask a developer to run the purge): a confirmed lead's "View consent" still shows the words; an unreviewed suggestion is gone.


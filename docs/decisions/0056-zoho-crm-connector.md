# 0056 — Integrations: Zoho CRM, the connection and sending a lead (18 Dec 2026)

Status: proposed, built on Saksham's go-ahead ahead of Pramod's sign-off, like ADR 0055. Behind
the `leads` flag and the plan switch (`leadLimits.integrations`). Nothing is deployed with Zoho
keys set. The spec's "no integrations" constraint (CRM spec v0.2, line 11) is overridden here
exactly as ADR 0055 says it is for HubSpot.

ADR 0055 stands as written. Everything it decides that is not about HubSpot's own API holds
for Zoho without being repeated: one connection per workspace per app (§3), consent all or
nothing (§4), the matching order and "several matches change nothing" (§5), a value the
business holds is never overwritten (§6), the outbox the database writes and the retries that
live on the row (§7), who can use it (§8), a connection proved before an automation reads
`running`, the failed-sends list and the ops alerts. This record holds only what Zoho makes
different.

## Scope

Built: connecting a Zoho CRM account (17 Dec) and sending a lead to Zoho's **Leads** module
when it is created or moves stage (18 Dec). Outbound only.

Not built: bringing Zoho records in as leads, sending the leads a workspace already had,
do-not-call, the console's view of a Zoho connection, anything on Zoho's Contacts, Deals or
Accounts. When the import is built, an imported record starts with `consent_source: none`,
as ADR 0055 "Inbound" has it for HubSpot.

## 1. The connection (17 Dec)

- **One client, every data centre.** A server-based client in Zoho's API console with multi-DC
  on. Every sign-in starts at `accounts.zoho.com`; Zoho names the account's data centre on
  the redirect back (`location`, `accounts-server`). Both arrive in a query string anyone can
  write and the token request carries our client secret, so neither is used as received: the
  region picks its hosts from the table in `zoho-regions.ts`, and an `accounts-server` or an
  `api_domain` that is not the table's own is refused. Ten regions; China is left out (a
  separate sign-in address we send nobody to).
- **Secrets**: `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `ZOHO_REDIRECT_URI`, and
  `ZOHO_CLIENT_SECRET_<REGION>` where the console gave a data centre its own. Unset =
  `NOT_CONFIGURED`. The e2e config blanks them.
- **Only `ZohoGateway` talks to Zoho.** Plain HTTPS, no SDK. The client secret and the refresh
  token go in a form body, the access token in a header, and no error carries a response body.
- **Tokens.** The refresh token is sealed by `IntegrationTokenCipher` in
  `integration_connections`. Zoho's refresh answers no new refresh token. An access token
  lasts an hour and Zoho mints ten per refresh token in ten minutes, so one is kept in the
  process's memory for its hour (never in the database or Redis) and callers asking at the
  same moment share one refresh. A refused grant marks the connection `needs_reconnect`.
- **Routes** (owner/admin): `POST /integrations/zoho/connect` (`client: false`, the attempt's
  `zhc_` cookie from `connect-cookie.ts`), the public `GET /integrations/zoho/callback`
  (always a 302 to `/app/settings/?tab=integrations&app=zoho&zoho=<outcome>`) and
  `DELETE /integrations/zoho`. `GET /integrations` lists the connection beside HubSpot's.
- Zoho issues a refresh token per consent, so the token of a failed attempt and the one a
  reconnect replaces are ours to revoke.

Exit check: `test/d40-zoho-connection.e2e.test.ts` (44), `zoho-regions.test.ts` (7).

## 2. Permissions

`ZOHO_SCOPES` in `@portal/schemas`: `ZohoCRM.modules.leads.READ`, `.CREATE`, `.UPDATE` (no
delete), `ZohoCRM.settings.fields.READ` and `.CREATE` (our own fields, once),
`ZohoCRM.org.READ` (the account's name), and since 18 Dec **`ZohoSearch.securesearch.READ`**:
Zoho's record search needs it beside the module's read. An account connected on 17 Dec lacks
it and has to connect again; a send from such an account fails as `permission`
(`OAUTH_SCOPE_MISMATCH` is read like HubSpot's `MISSING_SCOPES`).

## 3. What a lead is in Zoho

A record of the Leads module. The catalogue gained `lead_created_zoho_lead` and
`stage_changed_zoho_lead`, app name `Zoho`; the triggers of ADR 0055 §7 write their rows
unchanged (`provider = lower(app_name)`), and the migration only widened the two provider
checks. A workspace with both apps connected and both automations on gets one row per app,
and one app failing never holds back the other.

The sender is `ZohoDeliverySender`, a `DeliverySender` beside HubSpot's;
`IntegrationDeliveryService` still owns the rows, their order and the retries. The pure rules
are `zoho-lead.ts`.

**Standard fields** (`First_Name`, `Last_Name`, `Email`, `Phone`): written on a lead we
create, and on a lead that already existed only where Zoho has nothing (`zohoFillEmpty`).

**Zoho refuses a lead without a last name.** A new lead for a person with no last name gets
the first name there, else the phone number, else the email, else "Unknown"
(`zohoNewLeadFields`). Never written onto an existing lead. Company is not required by the
API and is not sent.

**Our five fields are custom fields on the Leads module, found by label.** "Oraly Funnel",
"Oraly Stage", "Oraly Lead Status", "Oraly Lost Reason", "Oraly Stage Changed At"
(`ZOHO_OWN_FIELDS`). Zoho chooses the API name when a field is made (and the create answer
does not carry it), and a write naming a field the account does not have is accepted with
the value dropped. So the names are read from the account before a lead is written
(`ZohoConnectionService.fieldsFor`, made when missing, five a request, kept an hour per
connection) and never guessed. These five, and the do-not-call checkbox added later the same
day (the sixth, below), are the only fields overwritten. No workflow
`trigger` is named on a write, so the account's own workflows run as they would for a person.

**An account that cannot have custom fields** (Zoho answers `LIMIT_EXCEEDED` or the like: the
edition's limit, or an edition with none) still gets its new leads, with the standard fields
only. A stage change has nothing it may write there and settles `skipped: fields_unavailable`.
The connection check still passes. This is a default, owed a decision.

## 4. Finding the lead

Stored link (`integration_links`), else the link of another lead of the same contact, else
Zoho's search by email, else by phone.

**Zoho's search is loose** (`equals` behaves like "contains", and similar-looking values come
back), and a just-created record is not searchable for a while. So every result is held to
the person by `zohoMatches`: the email exactly, case apart, against `Email` and
`Secondary_Email`; or the number digit for digit against `Phone` and `Mobile`, with or without
its country code, whatever the punctuation. The phone search is sent the national digits,
which a number typed either way contains. With an email to go by, a shared phone number is
never a match.

One match is updated. None creates a lead. Several settle the row `ambiguous`
(`several_by_email` / `several_by_phone`) and write nothing.

**A unique field of the account's** (many make Email unique) answers a create with
`DUPLICATE_DATA` naming the lead that holds the value: that lead is adopted, linked, and gets
our own fields only.

**A linked lead that is gone.** Zoho answers `INVALID_DATA` for the id whether the lead was
deleted or converted to a contact. One more search (`converted=true`) tells them apart. A
converted lead settles `skipped: converted` and keeps its link, so nothing is written to it
again and no second lead is made for a person the business already moved on. A deleted lead
loses its link and is looked for again, then created.

## 5. Failures

- A refusal a retry cannot change is `ZohoRejected` (the row fails with Zoho's machine code
  only: its `message` and `details` can quote the lead). Zoho reports a refused record inside
  the body under a 2xx or 207 as readily as a 400, so the record's own `status` is read.
- A timeout, a 5xx, `TOO_MANY_REQUESTS` and the codes for a record another user holds are
  `ZohoUnavailable`: the row waits and is tried again on ADR 0055's schedule. Zoho documents
  no `Retry-After`; one is honoured when sent.
- A 401 on a token this process still held drops the held token; the next try refreshes.
- The customer-facing kinds (`rate_limit`, `permission`, `rejected`, `unreachable`, `expired`)
  and the ops alerts are the shared ones.

## 6. A proved connection

`ZohoConnectionService.verify`: a token, our fields made, one search that matches nobody.
Run inside the callback and by the tick's `integration-check` job, which now carries a
`provider` (job id `intc-<workspace>` for HubSpot as before, `intc-zoho-<workspace>` for
Zoho). No test lead is ever written to the customer's Zoho. Connecting another Zoho account,
or disconnecting, deletes the workspace's Zoho links; a reconnect makes waiting rows due.

Exit check: `test/d41-zoho-deliveries.e2e.test.ts` (26) against `FakeZoho`
(`test/zoho-fixtures.ts`), `zoho-lead.test.ts` (9). HubSpot's suites are unchanged and pass
(d34 10, d35 27, d36 44, d37 30).

## Not yet checked against a real Zoho account

Read from Zoho's v8 reference and built into the fake; none of it has met a real account:

1. Whether the Free edition lets a field be made at all, and the exact code when it does not.
2. That the phone search finds a number stored with punctuation from its national digits.
3. What an update to a converted lead answers, and that the `converted=true` search finds it.
4. Where `DUPLICATE_DATA` names the existing lead's id.
5. That an unknown field name on a write is dropped silently rather than refused.
6. The API hosts of the Canadian and Saudi data centres.

`pnpm --filter @portal/api verify:zoho` covers the sign-in, the exchange, a refresh and the
revoke. With `--lead` (written 18 Dec, not yet run) it also makes our fields, creates one
lead, finds it by email and by phone, moves it, and creates it again, which answers rows 1, 2,
4 and 5. We hold no delete permission, so the lead it makes is removed by hand. Rows 3 and 6
need a lead converted by hand and an account in those data centres.

## Earlier leads and do-not-call (18 Dec, later)

- **Earlier leads.** `GET|POST /integrations/zoho/backfill` are HubSpot's two routes for Zoho:
  the same service with the app as an argument, the same eligibility, pace and caps
  (ADR 0055 addendum). Rows are ordinary `lead.created` rows of the Zoho "new lead"
  automation. A backfill for one app queues nothing for the other.
- **Do-not-call.** A third automation, `dnc_changed_zoho_lead`, on the existing
  `dnc_entries` trigger. It writes a sixth field of ours, the checkbox "Oraly Do Not Call",
  with the list as it stands when sent, and ordinary sends carry it while the automation is
  on. Only a Zoho lead that exists is marked (`skipped: no_contact` otherwise); a converted
  lead is left alone; an account without the field skips (`fields_unavailable`). Zoho's own
  Email Opt Out and consent records are never touched.
- Not yet checked against a real account: that Zoho makes a field of `data_type: boolean`
  from the fields API and takes `true` / `false` for it.

## Inbound: a view of Zoho's leads into a funnel (18 Dec, later)

Built on the same go-ahead as HubSpot's import (ADR 0055 "Inbound") and owed the same sign-off
and counsel's answer.

- **What is imported is a view.** Zoho has no contact lists for the Leads module; its saved
  filters are custom views, and every account has the built-in ones ("All Leads", "My Leads",
  "Today's Leads"). The customer picks one view and one funnel. Importing the whole module with
  no choice was rejected: it gives the customer no way to bring in a part of their leads.
- **An eighth scope**, `ZohoCRM.settings.custom_views.READ`, to list the views. An account
  connected before it keeps sending; its import section asks it to connect again.
- **Reading**: `GET /crm/v8/settings/custom_views?module=Leads`, then
  `GET /crm/v8/Leads?cvid=&fields=&per_page=50&page=`. Zoho pages by number only up to 2,000
  records; past that the next page is asked for with the `page_token` of the last answer. A
  view that gives no token there stops the run as `max_read` with what it has.
  `converted` is left at Zoho's default, so a converted lead is never read.
- **The rules are HubSpot's, held in one file** (`lead-import.ts`): a lead at the funnel's entry
  stage with `consent_source: none` and `source: zoho`; no phone or an invalid one is skipped
  (`Phone`, then `Mobile`); a person who is already a lead of the funnel is not added, the link
  is stored and only an empty first name, last name or email is filled; 5,000 new leads and
  50,000 records read a run; the plan's lead limit under `leads:<ws>`; each page of 50 is one
  transaction with the run's counts and cursor.
- **Nothing is written to Zoho by the import.** With "New lead to Zoho CRM lead" on, the entry
  row fires the outbox as for any new lead and the send updates the linked Zoho lead with our
  fields; it creates no second record.
- A view deleted while a run is going ends it `list_gone`: a refused read is followed by one
  read of the views, and the run ends only when the view is no longer among them.

Checked against a real account on 18 Dec (the "Oraly Dev" organisation, through the portal):
the consent with the eighth scope, the views answer (fourteen built-in views listed), one
page of "All Leads" read by `cvid`, a lead that already existed counted and left alone, a new
lead made in a second funnel with `source: zoho` and no consent, and its send going back to
the same Zoho record (the next read of the view still held one lead).

Not yet checked against a real account, from Zoho's reference and the fake only: a second
page of a view, whether `page_token` is
accepted together with `cvid`, what a deleted or foreign `cvid` answers (the reference does
not say; the fake answers 400 `INVALID_DATA`), and the answer for a view with no records
(204 assumed). The reference also states no API-credit cost for these reads.

Exit check: `test/d42-zoho-import.e2e.test.ts` (16); HubSpot's `d37` (30) runs on the shared
rules unchanged.

## Checked against a real Zoho account on 18 Dec

One run from a dev box, through the portal, against a Zoho CRM organisation made that day in
the India data centre (its edition was not noted; a new organisation may be on a trial, so
row 1 above stays open for the Free edition):

- The consent page offered the seven scopes and the callback stored the connection
  (`region = in`, `https://www.zohoapis.in`).
- The connection check passed on its first run: a token, our five fields made, one search.
- A new Oraly lead became one record in Zoho's Leads with its name, email and phone and with
  funnel, stage, status and stage-changed time in our five fields; lost reason stayed empty.
  The `yyyy-MM-ddTHH:mm:ss+00:00` time was accepted.
- A stage move updated that same record by its stored id; the Leads list still held one record.
- Both sends settled `sent` on the first attempt.

Not exercised by that run: the search by email or phone (the update went by the stored id),
a duplicate, a converted or deleted lead, several matches, and any other data centre.

## Deploy order

1. Add the redirect URI to the Zoho client and put `ZOHO_*` in SSM for the environment.
2. Portal and console before the API, as for every new catalogue row and status.
3. The migration `20261218120000_integration_zoho_deliveries` is additive.
4. Any account connected before the search scope was added connects again.

## Sign-off list for Pramod

| # | Question | Proposed |
| --- | --- | --- |
| 1 | Zoho CRM as a named connector under ADR 0055's terms | Yes |
| 2 | An Oraly lead is a Zoho Lead, never a Contact or a Deal | Yes |
| 3 | The last name of a person we hold none for | First name, else phone, else email, else "Unknown" (§3) |
| 4 | A lead the business converted in Zoho | Stop writing to it; make no new lead (§4) |
| 5 | An account whose edition has no room for our fields | New leads still sent, stage changes skipped (§3) |
| 6 | Company on a new lead | Not sent |
| 7 | Import from Zoho, earlier leads, do-not-call | Not built; each on request |

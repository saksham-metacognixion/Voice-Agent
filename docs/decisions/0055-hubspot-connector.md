# 0055 — Integrations: a direct HubSpot connector, then Mailchimp (14 Dec 2026)

Status: proposed, waiting on Pramod's sign-off. The connection was built on 14 Dec ahead of it
(see Build notes); the rest waits. Would supersede ADR 0054 §1 (the two layers and their
order) and §3 rows 1 and 2; ADR 0054 §2 (what an integration can never change) stands as written.

**This still overrides a hard constraint of the spec** (`docs/oraly-crm-spec.md` v0.2, line 11:
"No integrations with external products"; line 50 lists HubSpot, Salesforce, Google Sheets, Zapier
and calendars as out of scope). The spec needs a new version before this is accepted; the
proposed wording is `docs/oraly-crm-spec-v0.3-proposed.md`.

## Problem

ADR 0054 proposed an open layer first (a signed intake endpoint in, customer-registered webhooks
out) with named connectors on top. A Zapier build on that plan was started on 9 Dec and removed on
14 Dec before it was committed. The direction since 14 Dec is a connector of our own against
HubSpot's standard OAuth and REST API, with Mailchimp after it.

What exists today is the catalogue (Settings → Integrations, module `integrations`): five seeded
automations, a switch per workspace, and nothing that runs one. Two of the five name HubSpot:

| Catalogue id | Event | What it promises |
| --- | --- | --- |
| `lead_created_hubspot_contact` | `lead.created` | add the lead to HubSpot as a contact |
| `stage_changed_hubspot_update` | `lead.stage_changed` | update the matching HubSpot contact |

Both send data out. Nothing in the catalogue brings a lead in.

## Decision (proposed)

### 1. Outbound only in the first build

The first build runs the two automations above and nothing else. Bringing HubSpot contacts in as
leads is a second piece with its own ADR, for two reasons:

- A lead from another CRM needs consent evidence before it may ever be dialed (ADR 0054 §2), and
  whether consent recorded in HubSpot counts is still with counsel.
- Imported rows must pass the import wizard's mapping, validation and duplicate rules, and
  `intake_channels` has no routes yet.

Outbound needs neither. It depends only on leads existing, which they do.

### 2. One gateway, plain HTTPS

`HubSpotGateway` in `modules/integrations` is the only code that talks to HubSpot, as
`GoogleCalendarGateway` is for Google (ADR 0051 §2). No SDK. Every request is bounded, a token
never travels in a URL, and its errors never carry HubSpot's response body.

Not used: HubSpot's MCP server (built for an assistant acting for one person, not a background
sync for a workspace), Zapier (removed 14 Dec) and a unified vendor (ADR 0054 §3 row 5).

### 3. One connection per workspace per app

A new table `integration_connections`, unique on `(tenant_id, provider)`, with RLS like every
workspace table. The connection belongs to the workspace, not to the member who made it.

The connect flow copies the calendar's, decision for decision (ADR 0051 §4 to §7):

- `POST /integrations/hubspot/connect` (owner/admin, verified email) answers HubSpot's consent URL
  with a one-time `state` kept in Redis for ten minutes, and sets the per-attempt cookie so the
  link works only in the browser that asked for it.
- `GET /integrations/hubspot/callback` is public and always a redirect to
  `/app/settings/?tab=integrations&app=hubspot&hubspot=<outcome>`.
- The membership is read again when the browser comes back.
- The refresh token is envelope-encrypted with the connection id as the AAD, as the calendar's is.
- `needs_reconnect` is a state, set only when HubSpot refuses the grant or the envelope cannot be
  read. An outage is never read as a lost grant.
- `DELETE /integrations/hubspot` removes the connection and deletes the refresh token at HubSpot.

`HUBSPOT_CLIENT_ID`, `HUBSPOT_CLIENT_SECRET` and `HUBSPOT_REDIRECT_URI` come from SSM. Unset, the
routes answer `503 NOT_CONFIGURED` and `connect_available` stays false.

### 4. Permissions: contacts only, all or nothing

| Scope | Why |
| --- | --- |
| `oauth` | required of every app |
| `crm.objects.contacts.read` | find the contact a lead matches |
| `crm.objects.contacts.write` | create and update it |
| `crm.schemas.contacts.write` | create our own contact properties once, at connect (§6) |

A consent that grants less is refused whole, as a partial Google consent is. No deals, companies,
tickets, owners or marketing scopes.

### 5. Matching a lead to a contact

Our leads are keyed on phone; HubSpot treats email as a contact's identity and lets several
contacts share a phone number. The rule:

1. A lead we have already sent keeps its HubSpot contact id on our side
   (`integration_links`: workspace, provider, lead, external id). Every later update goes to that
   id and nothing is searched again.
2. First send: search by email when the lead has one, else by phone.
3. Exactly one match is updated and linked. No match creates a contact and links it.
4. Several matches change nothing in HubSpot. The delivery is marked `ambiguous` and shown on the
   Integrations card, because picking one would write a stranger's record.

A contact deleted in HubSpot (a 404 on the linked id) drops the link and the next event starts
again at step 2.

### 6. What is written, and what never is

- **On a new contact**: first name, last name, phone, email.
- **On a contact that already existed**: a standard field is filled only when it is empty in
  HubSpot. Their value is never overwritten (ADR 0054 §3 row 3).
- **Always, in a property group of our own**: funnel name, stage name, lead status
  (open / won / lost and the lost reason), and when the stage last changed. These are created at
  connect and are the only properties we overwrite.
- **Never**: HubSpot's own lifecycle stage or lead status, a transcript, a recording link, or any
  card field the business captured, until the owner asks for a field mapping.

A do-not-call request on our side was not sent in the first build; since 15 Dec it is (see "Do-not-call and earlier leads" below). HubSpot removing or changing a
contact changes nothing on our side: there is no inbound path.

### 7. Delivery is an outbox row and a queue of its own

- The lead write that creates the event also inserts an `integration_deliveries` row in the same
  transaction, with a unique `dedupe_key` (`<automation id>:<lead id>:<stage_history id>` or
  `…:created`). No row is written for a workspace whose switch is off, whose connection is not
  `active`, or whose plan or flags refuse (`integrationGate`, `leadLimits.integrations`, asked as
  the row is written and again as it is sent).
- A worker job on a new `integrations` queue sends it. A slow HubSpot must not delay a `calls`
  write-behind or a webhook that moves credits, the same reason `prompting` and `leads` are
  separate.
- Retries with exponential backoff for a timeout, a 5xx and a 429 (waiting what HubSpot asks). A
  4xx is permanent. A refused grant sets `needs_reconnect` and leaves the rows `pending`, to go
  out when the owner reconnects, for at most 7 days.
- Events for one lead go out in order: a job sends the lead's oldest unsent row first.
- The automation's status gains `running`, `needs_reconnect` and `failing` beside `off` and
  `not_running`. The Google Sheets rows stay `not_running`.
  (18 Dec: the three Google Sheets rows were removed from the catalogue by migration
  `20261218150000_integration_remove_google_sheets`; it had no connector. The `call.completed` /
  `call.missed` events and the `integrations` flag stay, with no automation using them.)
- Soft-deleted and merged leads send nothing. A test call creates no lead, so it sends nothing.

### 8. Who can use it

Unchanged from the catalogue: owner or admin, the `leads` flag for `lead.*` events, and the plan
switch `leadLimits.integrations` (Growth and above). A downgrade stops new rows; the connection is
kept.

### 9. Mailchimp is second, and gets its own ADR

Mailchimp is an email-audience tool, not a CRM. Three facts decide its shape:

- An audience member is identified by email. A lead with no email cannot be sent.
- Adding someone as `subscribed` asserts that they agreed to marketing email. A lead who agreed to
  be called has not agreed to that.
- Being subscribed in Mailchimp is not consent to be called, so Mailchimp is never a lead source.

So the proposal is outbound only: "add the lead to an audience you choose, with a tag", for leads
that have an email. It reuses `integration_connections`, the connect flow, the outbox and the
queue from this ADR, which is why HubSpot is built first. Salesforce moves behind it.

## Alternatives considered

- **The open layer of ADR 0054 first.** Dropped on 14 Dec with the Zapier build. It can return
  later; nothing here blocks it.
- **Two-way sync in the first build.** Refused for now, see §1.
- **Identity by email only**, using HubSpot's upsert. Refused: many of our leads have a phone and
  no email, and each would become a new contact on every event.
- **Writing our stage into HubSpot's lifecycle stage.** Refused: it is the business's own field
  with its own meaning, and their workflows fire on it.

## Consequences

- New tables: `integration_connections`, `integration_links`, `integration_deliveries`. A seventh
  BullMQ queue. One new outside account: a HubSpot developer app per environment.
- **The dev app exists** (14 Dec): project `oraly-dev` in the MetaCognixion HubSpot account, config
  in `infra/hubspot/dev/`, uploaded with `@hubspot/cli`. HubSpot accepted the four scopes of §4 as
  named. This account has no legacy apps: an app is a project uploaded from the CLI.
- **Distribution is a choice** (`distribution` in the app's config). `private` with OAuth installs
  only into accounts on an allowlist we keep in the project's settings, so each design partner's
  HubSpot account is added by us before their Connect works. `marketplace` is the setting for any
  customer installing it; what review HubSpot asks for it has not been read yet. Dev is `private`.
- **Still from memory, to be read from HubSpot's docs before the build**: the per-account request
  limit and the access token's lifetime.
- Lead names and phone numbers leave our system at the customer's instruction. The §17 purge and a
  workspace delete request do not reach what was already sent. The Integrations card and the
  privacy notice have to say so. A question for counsel.
- Estimate, not measured: 30 to 50 hours for HubSpot (ADR 0054's connector figure), less for
  Mailchimp because the connection, outbox and queue already exist.
- Copy for the new states and outcomes ships in en, ar and fr-CA.

## Build notes

**The build started on 14 Dec on Saksham's go-ahead, ahead of the sign-off below.** It stays
behind the `leads` flag and the plan switch, and nothing is deployed with HubSpot keys set.

Built so far, the connection only (§3, §4): `integration_connections`, `HubSpotGateway`,
`HubSpotConnectionService`, `GET /integrations`, `POST /integrations/hubspot/connect`,
`GET /integrations/hubspot/callback`, `DELETE /integrations/hubspot`. Exit check:
`test/d35-hubspot-connection.e2e.test.ts` (27). Nothing sends a lead yet, so a switched-on
automation still reads `not_running`. The portal's panel (Settings → Integrations → HubSpot: connect, the connected
account, reconnect, disconnect) was added the same day and says that nothing is sent yet.

Read from HubSpot's docs on 14 Dec and built to:

- OAuth is the dated API, `https://api.hubapi.com/oauth/2026-09/token` (and `/introspect`,
  `/revoke`). `/oauth/v1` stops on 16 Feb 2027 and carried tokens in URL paths.
- An access token lasts 30 minutes. Every refresh answers a refresh token; the docs do not say
  whether it changes, so `accessFor` stores a new one when it differs.
- A refused refresh token is `error: invalid_grant` / `status: BAD_REFRESH_TOKEN`. The docs give
  the body and not the HTTP status, so any 4xx with that body is read as a lost grant.
- Deleting a refresh token does not remove the app from the account. Disconnect deletes the
  token; the owner removes the app in HubSpot. An uninstall call exists
  (`DELETE /appinstalls/2026-09/external-install`) and is not used.
- **Install limits**: a private OAuth app installs into at most 10 allowlisted accounts; a
  marketplace app into at most 25 before HubSpot has reviewed and listed it, unlimited after.
  Test accounts do not count. This bounds the design-partner phase (sign-off row 10).
- Rate limits: a private app, 100 requests per 10 seconds on a free or Starter HubSpot account
  (190 above) and 250,000 a day per account; a marketplace app, 110 per 10 seconds per account.
  A 429 names its policy in the body; `Retry-After` is not documented for it.
- The person approving must be a super admin of the HubSpot account or hold its marketplace
  permission.

Decisions taken while building, for review:

- Connecting needs what switching a HubSpot automation on needs (the `leads` flag and a plan
  with integrations). Disconnecting is never refused.
- All four routes are owner/admin, like the catalogue.
- The token of a failed attempt is deleted at HubSpot only when the workspace has no working
  connection or the attempt was for another account (the calendar's `mayRevoke`, kept because
  HubSpot does not say whether two grants of one account share a token).

### Sending, built 14 Dec

The two automations run. What was built as §5 to §7 say, and where the build differs:

- **The outbox row is written by a database trigger** on `stage_history`, not by each leads
  service. Seven services and jobs move leads; a trigger covers all of them and any added later,
  in the same transaction. It checks the switch and the connection. **The plan and the flags are
  asked when the row is sent, not when it is written** (§7 said both): a trigger cannot read the
  resolved plan. A row for a workspace that may not send is settled `skipped`.
- **Retries live on the row** (`attempts`, `next_attempt_at`), not on the queue job. The
  every-minute `integration-deliveries` tick hands each lead with a due row to the `integrations`
  queue, so a send starts within about a minute of the lead event.
- **Our properties are created on first use, not at connect** (§4, §6): the first write HubSpot
  refuses with a 400 creates the group and the five properties, then the write is tried once
  more. No state to keep, and a property deleted in HubSpot later is made again.
- A row waiting on a reconnect is not counted as an attempt and expires 7 days after its event.
- A contact created a moment before a crash may be created twice: HubSpot's search does not see
  a new contact at once, and the link is stored after the create.
- A "stage change" for a lead with no link yet (the "new lead" automation off) follows §5: it
  looks for the contact and creates one when there is none.

Read from HubSpot's docs on 14 Dec: search is `POST /crm/objects/2026-09/contacts/search`, five
requests a second per account; phone searches use the `hs_searchable_calculated_*` fields, which
hold the number without its country code; a new contact needs at least one of email, first name
or last name. **Checked against a real account on 14 Dec** (one test lead in a dev workspace, created and then
moved one stage; contact created, the five properties written, the update sent to the same contact
by its stored id): the property-group route (`POST /crm/v3/properties/contacts/groups`, 409
`GROUP_EXISTS` on a repeat), 409 for an existing property and for an existing email (the body names
the existing id), 400 `PROPERTY_DOESNT_EXIST` for an unknown property, 404 for a missing contact,
and a search hit on `email`, on `phone` in E.164 and on `hs_searchable_calculated_phone_number` with
the national number. The first send on the new account failed once as `unavailable` and went
through on the retry a minute later; the cause was not captured, because the row records no status
and the dev worker's log is not kept. **Checked on 15 Dec** (`pnpm --filter @portal/api verify:hubspot`, dev only): a lead with only
a phone number, no name and no email, is created as a contact (HTTP 201; the docs' "at least one of
email, first name or last name" is not enforced by the API), and the search finds it again by that
number alone. The script deletes its lead and archives its contact.

### What a failed try met, 15 Dec

A row that failed, or failed once and then went through, now says why. Four columns on
`integration_deliveries`, written on every failed try and kept when a later try succeeds:
`last_step` (which request of ours: `refresh`, `search`, `create`, `update`, `property`,
`token open`, `internal`), `last_status` (the HTTP status, null when no answer came),
`last_error` and `last_attempt_at`.

- `last_error` is one or more single words joined by `/`, never a sentence: HubSpot's
  `category`, `subCategory`, `errorType` and `policyName` (so a daily limit reads
  `RATE_LIMIT/DAILY`), the OAuth answer's `error` and `status` on a refresh, `timeout` for our
  own 8 s deadline, the socket's code (`ECONNRESET`, `ENOTFOUND`) for a dropped connection,
  `unreadable_answer` for a 2xx we could not read. `errorWords()` in the gateway is the filter:
  HubSpot's `message` quotes the values it refused, an email or a phone number among them, so
  anything that is not one machine word is dropped. A test posts a message holding the lead's
  email and phone and reads the row back.
- A token that could not be had used to reach the delivery as a bare "could not reach HubSpot".
  `accessFor` now puts an `AccessFailure` (step, status, word) on that error's `cause`; the
  customer's message is unchanged.
- A row waiting on a reconnect writes none of this: it is not a try.
- A request HubSpot refused outright counts as a try (`attempts` goes up by one), so a failed row
  never reads "0 tries".

### Who sees it, 15 Dec

- **Staff**: the customer's page in the console has an Integrations tab. Two reads on `adminDb`,
  open to every staff role: `GET /admin/customers/:id/integrations` (the connected apps with
  their state, account domain and account id, and the workspace's switches) and
  `GET /admin/customers/:id/integration-deliveries?status=&cursor=&limit=` (a page of sends,
  newest first: event, automation, lead id, status, reason, tries, next try, the four `last_*`
  columns, the contact id). Neither answers a token, the connecting person's email or anything
  about the lead but its id. `AdminIntegrationsService`; nothing is written, so no reason code.
- **The customer** is told the kind of cause, never the words: `automationItem.last_failure` is
  one of `rate_limit`, `permission`, `rejected`, `unreachable`, `expired` (`deliveryFailureKindOf()`
  in `@portal/schemas`, from the newest failed row of the last day), and only while the
  automation's status is `failing`. The row shows `statusFailingBecause.<kind>` in the three
  locales, and the plain "failing" line when no kind is known.

### Do-not-call and earlier leads, 15 Dec

Two things the first build left out, built on Saksham's go-ahead. Bringing HubSpot contacts in
is still not built and needs its own decision.

**Do-not-call.** A third HubSpot automation, `dnc_changed_hubspot_contact` (event
`lead.dnc_changed`, off until the customer switches it on).

- The trigger `dnc_entries_integration_delivery` (after insert or delete on `dnc_entries`) writes
  one outbox row per live lead of the workspace whose contact has that number, in the list
  write's own transaction. So every way onto or off the list is covered: the lead card, the
  do-not-call page, a caller who asks on a call. Such a row has no `stage_history_id`
  (the column is nullable now).
- The send (`sendDnc`) writes one field, `oraly_do_not_call` (a checkbox of ours, sixth in the
  `oraly` group), with **the list as it stands when the row is sent**, not what the row was
  written for. Added and removed before the first send ends "false" whatever the order.
- It marks a contact that exists (the stored link, else the email and phone match) and never
  creates one: no contact is `skipped: no_contact`, several are `ambiguous`.
- While the automation is on, the ordinary sends carry the field too, so a contact created
  later says where its number stands from the start.
- Nothing of HubSpot's own is changed: no subscription status, no "do not contact" of theirs.
  The business decides what the checkbox means in its HubSpot lists and workflows.
- Checked against a real HubSpot account on 15 Dec (`verify:hubspot`): the field is created,
  written `true` and read back.

**Earlier leads.** `GET|POST /integrations/hubspot/backfill` (owner/admin; the POST needs a
verified email), `HubSpotBackfillService`.

- Counted and sent: the workspace's open and parked leads that have no HubSpot link and no send
  waiting or ambiguous. Won, lost, deleted and merged leads are left out.
- The POST writes ordinary `lead.created` outbox rows under the "new lead" automation, each
  pointing at the lead's newest stage row, so the contact carries the stage the lead is at now.
  Matching, fill-only-empty and retries are the ordinary send's. It needs that automation on
  (`409 CONFLICT`) and an active connection (`409 INTEGRATION_NOT_CONNECTED`).
- At most `BACKFILL_MAX_LEADS` (5,000) a request, due `BACKFILL_PER_MINUTE` (100) a minute apart,
  so a new lead is never behind a large request. Under the advisory lock
  `integration-backfill:<ws>`; a second press queues only what is left. One audit row,
  `integration.backfill_started`.
- The portal shows the count and one button in the HubSpot panel (`EarlierLeads`, states from
  the pure `backfillPanel()`), behind a confirmation that says how long it takes.

After the 15 Dec review of this addendum:

- `sending` counts only rows a backfill wrote (`:backfill:` in the `dedupe_key`). Counted over
  every pending row, an ordinary stage change on a retry hid the button and the panel said
  "sending earlier leads" about it.
- The count and the insert are one predicate (`ELIGIBLE`): a lead with no stage row to send is
  neither counted nor queued. A lead whose newest send HubSpot refused as invalid
  (`failed: rejected_400`) is left out as well, since the same details are refused again; any
  later event of the lead makes it eligible once more. The panel does not list such leads;
  staff see them on the console's deliveries tab.
- **One person, two leads.** A hand-off leaves the source lead open beside the new one, links
  are per lead, and HubSpot's search lags behind a create, so two sends at the same moment
  could each find nothing and each make a contact. Two things prevent it. Every send without a
  link of its own first reuses the link of another lead of the same `contact_id`
  (`sharedContact`: written by id, no search, then linked to this lead too). And a backfill
  makes the leads of one person due `BACKFILL_SAME_PERSON_GAP_MINUTES` (5) apart, so the first
  has made the contact before the second is sent. What is left: a hand-off made in the same
  minute the source lead was created, outside a backfill, can still send both at once.
- A backfill row that was only given a later slot (never tried, no reason) does not hold back
  a newer event of the same lead: when a do-not-call or stage change is due, the backfill row
  is sent first, at once. A row postponed by a failed try or a lost grant still stops the lead.
- **Deploy order: the portal and the console before the API.** The migration adds the
  `lead.dnc_changed` catalogue row before anything restarts, and the clients parse responses
  against `integrationEvent`: an old portal fails to load the Integrations tab, and an old
  console the deliveries tab once a do-not-call row exists. The new portal against the old API
  is safe (the backfill GET is a 404 and the section shows nothing).
- The confirmation no longer says "open leads only": parked leads are sent too.

### A proved connection, the failed sends and ops alerts, 15 Dec

The card's three open items. Backend only so far: the portal does not show `checking` or the
list yet.

**"On only after a test record arrived."** No test contact is written into the customer's
HubSpot: their workflows could email it, and it could count as a contact they pay HubSpot
for. The connection is proved instead (`HubSpotConnectionService.verify`): a fresh token, our
own contact properties made (a write to the account's schema, harmless to repeat) and one
search for an address under the reserved `.invalid` domain (a read that matches nobody). It
runs inside the callback, after the connection is stored, and never fails the connection.

- `integration_connections.verified_at` is set by a check that passed **or by the first lead
  that arrived** (`markDelivered`), whichever is first. A failed check records `checked_at`,
  `check_attempts` and what it met (`check_step`, `check_status`, `check_error`: machine words).
- `automationStatusOf` reads `running` only for a proved connection. Unproved it reads
  `checking`, and `failing` once the check has failed `CONNECTION_CHECK_FAILURES` (3) times,
  with `last_failure` from `checkFailureKindOf`. A failed send still outranks the check.
- Sends are **not** held back while a connection is unproved: the status is what is shown, and
  a lead that goes through is the proof.
- The every-minute tick hands unproved active connections to the `integrations` queue
  (`integration-check`, `intc-<workspace id>`, one attempt): 2 minutes after a failed check,
  30 minutes once it has failed three times, 50 a tick.
- The same account connected again keeps its proof; another account starts unproved.
- The migration marks a connection that already delivered a lead as proved. Any other
  existing connection is checked by the first tick after the deploy.

**Recent failures.** `GET /automations/failures` (owner/admin, `AutomationsService.failures`):
the sends of the last 7 days that failed or matched several contacts, newest first, 20 at
most with `more`. Each names the automation, the lead (name and phone: only owners and admins
reach it; null once the lead is deleted or merged), the tries and a kind of cause
(`deliveryFailureKindOf`), never HubSpot's words. This replaces "the panel does not list such
leads" above.

**Ops alerts.** `IntegrationAlertsService.evaluate` runs with the tick. A send is in trouble
when it failed for good in the last 24 hours (not `expired`: that is an owner who did not
reconnect) or still waits after 3 tries. Five in one workspace raise
`integration_deliveries_failing` (warning); three workspaces at once raise one
`integration_provider_failing` (critical) and none per workspace; a connection whose check
failed three times raises `integration_check_failing`. One alert per incident a day
(`alert:integration:{provider}:{scope}`, `SET NX`); Redis silent sends nothing. The fields are
counts, ids and the recorded machine words. The plan is the pure `alertsFor()`.

Not done: the portal's `checking` notice and failures list, and the console does not show a
connection's check yet (staff read it from the alert).

**Deploy order, again: the portal and the console before the API.** `checking` is a new value
of `automationStatus`, and an old portal fails to parse the automations list while any
automation reads it.

Exit check: `test/d36-hubspot-deliveries.e2e.test.ts` (44, ten of them these),
`modules/integrations/integration-alerts.test.ts` (6), `shared/schemas/src/integrations.test.ts` (11).

### Inbound: a HubSpot list's contacts as leads, 17 Dec

Built on Saksham's go-ahead, ahead of the sign-off and ahead of counsel's answer (row 12). §1
kept inbound out for two reasons, and this build answers each in the narrowest way:

- **Consent.** A lead brought in carries `consent_source: none` and no `consent_records` row.
  It is on the board and can be worked by hand; nothing may ring it, and no part of the import
  can record consent. Whether consent held in HubSpot may ever count stays with counsel, and
  nothing here depends on the answer.
- **The import wizard's rules.** There is no mapping: a contact is its first name, last name,
  email and phone, and nothing else is read. Validation is the lead's own (`toLeadPhone`, the
  workspace country for a number with no country code). The duplicate rule is the board's: one
  lead per person per funnel. `import_jobs` and `intake_channels` are left for the CSV wizard.

**What the owner does.** Settings → Integrations → HubSpot: pick one of the account's contact
lists and a funnel, press Import. One run reads one list into one funnel.

**Permission.** `crm.lists.read` joins `HUBSPOT_SCOPES` (five now, still all or nothing). An
account connected before 17 Dec lacks it: it keeps sending, and `hubspotImportBlockOf()`
answers `permission_missing` (`409 INTEGRATION_PERMISSION_MISSING`) until the owner connects
again. **The app project must be uploaded before the API is deployed**: the consent URL asks
for the five scopes, and HubSpot refuses a scope the app does not declare.

**HubSpot calls** (the gateway, nothing else): `POST /crm/lists/2026-09/search` (contact lists,
one page of 100, by name), `GET /crm/lists/2026-09/{id}` (name and size, and "is it there"),
`GET /crm/lists/2026-09/{id}/memberships` (ids, 50 a page, ordered by record id) and
`POST /crm/v3/objects/contacts/batch/read` (the five properties). Read from HubSpot's
reference on 17 Dec; the page sizes' maxima, the 404 for a missing list and the 207 for a
partly found batch are not stated there and are to be confirmed on the real-account run.

**The run** is an `integration_imports` row (one `running` per workspace and provider, by a
partial unique index) and an `integration-import` job on the `integrations` queue
(`hsimp-<id>`, five tries, 15 s to 120 s apart). `HubSpotImportService.run` reads a page,
closes nothing over the network, then writes the page in **one transaction**: the leads,
their links, the run's counts and its `cursor`. A retry therefore starts at a page nothing of
which was written, and the counts are exact. Each page asks the plan and the flags again. A
429 is waited out in place (three times, 15 s at most) before the try is given up. On the
queue's last try the run is closed `failed` instead of thrown; a run nothing moved for 15
minutes is closed `interrupted` by the next request.

**Per contact**, in order: HubSpot no longer has it → `gone`; a lead of the funnel is linked
to it → `existing`; no number → `no_phone`; no real number among `phone` and `mobilephone` →
`invalid_phone`; the person (by phone) has any lead in the funnel that is not deleted, closed
ones included → `existing`, and that lead is linked to the contact; otherwise a new lead at
the funnel's entry stage, `source: hubspot`, with a `stage_history` entry row, a timeline row
(`via: hubspot_import`) and an `integration_links` row. A person closed as Lost is not brought
back by a repeat: only a lead the business deleted is.

**Caps.** 5,000 new leads and 50,000 members read per run; the plan's "leads stored" under the
`leads:<ws>` lock. A run that stops on a cap is `done` with `stopped` (`plan_limit`,
`max_leads`, `max_read`) and does not count the person it stopped at; the next run starts at
the top of the list and skips everyone already here.

**Outbound beside it.** The entry row fires the outbox trigger like any new lead. With the
"new lead" automation on, that send finds the stored link, so it writes our `oraly_*`
properties onto the contact the lead came from and creates nothing; the sends of a large run
are spread at 100 a minute like a backfill. With the automation off nothing is written to
HubSpot at all.

Routes (owner/admin): `GET /integrations/hubspot/lists?query=`, `GET /integrations/hubspot/import`,
`POST /integrations/hubspot/import {list_id, funnel_id}`. Codes: `INTEGRATION_PERMISSION_MISSING`,
`IMPORT_IN_PROGRESS`, `PLAN_LIMIT`, and the connection's own.

**The portal.** "Import contacts" in the HubSpot panel: a list picker with search, the workflow
asked for only when the workspace has several (one is used without asking; none explains and
links to creating one), progress while the run goes, then a summary: imported, already in your
leads, skipped with the reason for each. The word "funnel" is not used there or on the leads
list; "workflow" is (« parcours », «مسار»). The C6 screens still say "funnel": renaming them is
a product-wide wording decision and is left open. `/app/leads/` became a plain list of every
lead with a Source column (HubSpot, Oraly, or the source's own words), because the import
needed somewhere to land before the C1 board exists.

Not built: ongoing sync (a contact added to the list later arrives on the next run), custom
field mapping, a source filter on the leads list, the console's view of a run, a frame on
`lead:{id}` per imported lead. A list longer than 50,000 members is never read past that
point: every run starts at the top.

**Importing again fills what is empty, and only that** (17 Dec, Saksham's decision). A contact
that is already a lead of the funnel, whether found by its stored link or by its phone number,
has its **empty** first name, last name and email filled from HubSpot. A detail that holds
anything is left alone, so whatever was typed or changed in Oraly wins; the write names the
empty value again, so a detail typed between the read and the write stays. Never read from
HubSpot for an existing lead: the phone, the stage, the owner, the tags, the card fields, the
source and the consent. A detail cleared on purpose in Oraly is empty and is filled again:
nothing records why a detail is empty, and tracking that was judged not worth it for now.
Before this, the fill happened for a lead found by phone and not for a linked one, and was
reported nowhere. The lead gets a `field_update` timeline row (`via: hubspot_import`, the
filled field names, never the values) and the run counts it in `updated_count`
(`counts.updated`, a part of `existing`); the summary shows "Missing details filled in".

Exit check: `test/d37-hubspot-import.e2e.test.ts` (30).

## Sign-off list for Pramod

| # | Question | Proposed |
| --- | --- | --- |
| 1 | Remove the spec's "no integrations" constraint in a new spec version | Yes, for named connectors only |
| 2 | Direction of the first HubSpot build | Out only (§1) |
| 3 | The four scopes (§4) | As listed, plus `crm.lists.read` since 17 Dec for inbound |
| 4 | Several HubSpot contacts match one lead | Change nothing, show it (§5) |
| 5 | Fields written (§6): no lifecycle stage, no transcript, no captured fields | As listed |
| 6 | Send a do-not-call request to HubSpot | Built 15 Dec as an automation of its own, off by default: a checkbox field of ours on the contact, nothing of HubSpot's own changed |
| 7 | Plan gate | Growth and above, as the catalogue has it |
| 8 | Second connector | Mailchimp, out only, leads with an email; Salesforce after |
| 9 | How a lead enters a Mailchimp audience | Decided in Mailchimp's ADR; the options are Mailchimp's double opt-in email, or only tagging people already in the audience |
| 10 | Distribution for design partners and for launch | `private` with an allowlist for design partners; `marketplace` before general availability. Staging was switched to `marketplace` (unlisted, 25 installs) on 15 Dec; `infra/hubspot/prod/` is written the same way and not uploaded |
| 11 | Send the leads a workspace already had when it connects | Not in the first build: only leads created or moved after connecting |
| 12 | Counsel: sending lead data to another product, and consent held in another CRM | Still open. Inbound was built on 17 Dec without waiting: a lead brought in carries no consent and cannot be rung, whatever the answer |
| 13 | "An automation shows as on only after a test record arrived" | Built 15 Dec as a check of the connection that writes no contact, or the first real lead, whichever comes first. A test contact in the customer's HubSpot is not written |
| 14 | Bring a HubSpot list's contacts in as leads | Built 17 Dec: one list into one funnel on request, name, email and phone only, no consent on the lead, nobody brought in twice |
| 15 | Ongoing sync from HubSpot (a new contact arrives by itself) | Not built. Needs HubSpot webhooks and a public route; proposed only after row 12 is answered |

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

A do-not-call request on our side is not sent in this build. HubSpot removing or changing a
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

## Sign-off list for Pramod

| # | Question | Proposed |
| --- | --- | --- |
| 1 | Remove the spec's "no integrations" constraint in a new spec version | Yes, for named connectors only |
| 2 | Direction of the first HubSpot build | Out only (§1) |
| 3 | The four scopes (§4) | As listed |
| 4 | Several HubSpot contacts match one lead | Change nothing, show it (§5) |
| 5 | Fields written (§6): no lifecycle stage, no transcript, no captured fields | As listed |
| 6 | Send a do-not-call request to HubSpot | Not in this build |
| 7 | Plan gate | Growth and above, as the catalogue has it |
| 8 | Second connector | Mailchimp, out only, leads with an email; Salesforce after |
| 9 | How a lead enters a Mailchimp audience | Decided in Mailchimp's ADR; the options are Mailchimp's double opt-in email, or only tagging people already in the audience |
| 10 | Distribution for design partners and for launch | `private` with an allowlist for design partners; `marketplace` before general availability |
| 11 | Send the leads a workspace already had when it connects | Not in the first build: only leads created or moved after connecting |
| 12 | Counsel: sending lead data to another product, and consent held in another CRM | Asked before inbound is designed |

# 0054 — Leads (CRM): connecting other CRMs, in P1 (8 Dec 2026)

Status: proposed, waiting on Pramod's sign-off. Written on 8 Dec 2026 from Pramod's request
that Oraly connect to other CRMs (HubSpot, Salesforce and others) as part of P1. **This
would override a hard constraint of the spec** (`docs/oraly-crm-spec.md` v0.2, header: "No
integrations with external products"; §1 lists HubSpot, Salesforce, Google Sheets and Zapier
as out of scope), so no work starts until he confirms the scope. Nothing here is built.
Would amend ADR 0053.

## Problem

The spec lets leads in by CSV and out by CSV, and nothing else. A business that already
keeps its leads in a CRM would have to export and import by hand, and would never see a
call's result where its team works.

"Any CRM" cannot be met by connectors alone: each one is separate work and upkeep.

## Decision

### 1. Two layers, built in this order

1. **An open layer any system can use.** One build covers every CRM, through the
   customer's own code or an automation tool.
   - In: the signed intake endpoint the spec already has (`POST /intake/:token`, CRM §6.3,
     moved from P2 to P1), taking JSON rows as well as a CSV file.
   - Out: webhooks the customer registers per workspace, signed, for `lead.created`,
     `lead.stage_changed`, `lead.call_completed`, `lead.closed` and `lead.dnc`.
   - Delivery is an outbox row per event with retries, like `notifications`.
2. **Named connectors on top**, HubSpot first, Salesforce second. Each is one gateway
   class, the only code that talks to that provider, as `GoogleCalendarGateway` is
   (ADR 0051): OAuth per workspace, the refresh token sealed by envelope encryption, a
   saved field mapping, `needs_reconnect` as a state.

A connector is a kind of intake channel (`intake_channels.type`), so its rows pass through
the same mapping, validation and duplicate rules as an upload.

### 2. What an integration can never change

- **Consent.** A lead from another CRM without consent evidence is imported and never
  dialed (CRM §2, §6.2). A connector's mapping must name the field that holds it.
- **Do-not-call.** Our lists decide. A CRM can add to them; it cannot remove from them.
- **One live lead per person per funnel**, matched on phone (ADR 0053).
- **No dial path.** A connector creates leads. Only the dialer decides to ring one, through
  `decideOutbound()`.

### 3. Assumptions taken, pending the owner

| # | Question | Taken as |
| --- | --- | --- |
| 1 | Which CRMs first | HubSpot, then Salesforce |
| 2 | Direction | Leads in; call result and stage out. No edits to the other CRM's own fields beyond the ones mapped |
| 3 | Which system wins a conflict | Ours for stage and call data, theirs for contact details that are empty on our side |
| 4 | Plan gate | Growth and above, like the other intake channels (CRM §11) |
| 5 | A unified vendor in between | Not used: it adds a monthly cost and a third company holding customer data |

### 4. Where it sits in P1

After the import wizard, lists, the dialer and the post-call job. Before those exist there
is no validated intake path to send rows through and no call result to send back.

## Alternatives considered

- **Connectors only.** Refused: "any CRM" would mean a new build for each one.
- **A unified vendor** (one integration, many CRMs). Refused for now, see §3 row 5.
- **Leave it to P3's "public API for intake".** Not what the 8 Dec request asks for.

## Consequences

- P1 grows. Estimate, not measured: 25 to 40 hours for the open layer, 30 to 50 hours per
  connector. With HubSpot alone that is roughly 1.5 to 2 weeks on top of the P1 sizing in
  `docs/oraly-crm-implementation-estimate.md`.
- New outside accounts: a HubSpot developer app and a Salesforce connected app, each with
  its own review before other companies can install it.
- A new §17-style item for counsel: whether consent recorded in another CRM is acceptable
  evidence.
- The spec needs a new version removing the hard constraint and its §1 exclusion list.

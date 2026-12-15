# Oraly CRM spec: proposed changes for v0.3 (14 Dec 2026)

Status: proposed, for Pramod. `oraly-crm-spec.md` stays at v0.2 and is not edited until he
accepts these. They are the spec side of ADR 0055 (a direct HubSpot connector, then Mailchimp).

Each change gives the line as it reads today and the text proposed in its place.

## 1. Header

| | Today (v0.2) | Proposed (v0.3) |
|---|---|---|
| **Date** | 28 Oct 2026 | the date of acceptance |
| **Version** | v0.2 — funnels specified in full (§5); "pipeline" renamed to "funnel" throughout | v0.3 — named connectors to other products allowed (§6A); the "no integrations" constraint replaced |
| **Hard constraint** | No integrations with external products. Leads enter by CSV (manual or automated), everything else happens inside Oraly. | A connector to another product never decides a call. Leads are dialed only with consent evidence held in Oraly, only through the dialer's own gates, and Oraly's do-not-call lists always apply. |

## 2. §1, "Out of scope (explicitly)"

Today (line 50):

> Any third-party integration (HubSpot, Salesforce, Google Sheets, Zapier, calendars). Export is CSV only.

Proposed:

> Any third-party integration other than the named connectors of §6A. Not in scope: Salesforce,
> Google Sheets, Zapier and other automation tools, a public webhook or API for customers, and
> bringing leads in from another product.

Add to "In scope (MVP)":

> Named connectors that send lead data out (§6A): HubSpot first, Mailchimp second.

"Calendars" leaves the list in any case. The Google Calendar connection and booking on the call
are built and live under the portal spec (ADR 0050 to 0052), so the line is already out of date.

## 3. New section, §6A "Connectors to other products"

> **6A.1 What a connector is.** A workspace connects its own account in another product once,
> from Settings → Integrations, by that product's OAuth consent screen. Owner or admin only. One
> connection per workspace per product. The workspace then switches on the automations it wants
> from a fixed catalogue.
>
> **6A.2 HubSpot (first).** Outbound only. A new lead is added to HubSpot as a contact; a stage
> change updates that contact. Oraly asks for contact permissions only. A lead is matched to the
> contact Oraly already linked it to, else by email, else by phone; when several contacts match,
> nothing is changed and the workspace is told. Oraly fills a standard contact field only when it
> is empty and otherwise writes only properties of its own (funnel, stage, lead status). It never
> writes HubSpot's lifecycle stage, a transcript or a recording link.
>
> **6A.3 Mailchimp (second).** Outbound only, for leads that have an email address: the lead is
> added to an audience the workspace chooses. How the person enters the audience (Mailchimp's own
> opt-in email, or only tagging people already in it) is decided before it is built. Being
> subscribed in Mailchimp is not consent to be called.
>
> **6A.4 What no connector may do.** Create a dial. Supply consent: a lead that arrives without
> consent evidence is stored and never dialed (§2, §6.2). Remove anyone from a do-not-call list.
> Break the one-live-lead-per-person-per-funnel rule.
>
> **6A.5 Failure.** A send that fails is retried. A connection the other product has revoked
> shows "Reconnect" and its sends wait up to 7 days. Nothing a connector does can delay or fail
> a call, a ledger write or a stage decision.
>
> **6A.6 Data.** Lead names, phone numbers and emails leave Oraly at the workspace's instruction.
> Oraly's retention purge and delete requests do not reach copies already sent; the Integrations
> screen says so.

## 4. §11, plan gates

Add one row:

| Item | Rule | Where set |
|---|---|---|
| Connectors (§6A) | Growth and above | SA5 Packs feature gates |

## 5. §13, API surface

Add: `GET /automations`, `PUT /automations/:id` (built, the catalogue's switches), and per
connector `POST /integrations/<product>/connect`, `GET /integrations/<product>/callback`,
`DELETE /integrations/<product>`.

## 6. §16, phasing

- P1 gains: "the HubSpot connector (§6A.2), after the lead card and stage moves it depends on".
- P2 gains: "the Mailchimp connector (§6A.3)".
- P3's "public API for intake" is unchanged.

## 7. §17, decisions needed

Add:

> 12. Connectors: confirm HubSpot then Mailchimp, outbound only, Growth and above; whether the
> leads a workspace already had are sent when it connects (recommended: no, in the first build);
> whether a do-not-call request is sent to HubSpot (recommended: not yet).
> 13. Counsel: sending lead data to another product at the workspace's instruction, and whether
> consent recorded in another CRM can ever be evidence for a call (needed before any connector
> brings leads in).

## 8. Appendix D, sync list

- `voice-agent-portal-spec.md`: D6 Settings gains the **Integrations** tab.
- `super-admin-spec.md`: SA5 Packs gain the connectors gate; SA2 Customer 360 shows a workspace's
  connections and their state.

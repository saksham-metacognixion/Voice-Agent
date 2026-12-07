# 0053 — Leads (CRM): dialing a consented lead, the AI after a call, and the data model (4 Dec 2026)

Status: accepted. The eleven §17 defaults and the eight decisions of §7 were taken by
Saksham on 4 Dec 2026 as the recommended way to build, without waiting for the spec owner.
**Counsel's sign-off on the four items of §17 #10 is still outside engineering**, and
dialing stays off for customers until it is in. Amends ADR 0031 §2–§3 and the scope line of ADR 0009. Spec:
`docs/oraly-crm-spec.md` v0.2 (cited here as "CRM §n"). Audit:
`docs/audits/oraly-crm-spec-audit.md`. Sizing: `docs/oraly-crm-implementation-estimate.md`.

## Problem

The CRM spec asks for two things earlier decisions forbid, and leaves eleven questions open.

1. **It dials leads.** ADR 0031 §2 says "outbound is a callback": no route takes a
   destination, and `decideOutbound()` refuses anyone who did not call the workspace in the
   last 90 days (`NO_PRIOR_CONTACT`). A lead from a CSV has never called.
2. **It runs the LLM after every reached call** (CRM §9). ADR 0009 scopes the LLM to
   brief → prompt.
3. **CRM §17** lists eleven decisions the schema depends on (stage set, templates, limits).

The spec also names columns and keys that already exist under other names, and a Redis
dialer queue that would not survive an outage.

## Decision

### 1. A consented lead is a second source inside the same gate

- `decideOutbound()` stays the only gate for a non-test outbound call. It gains a `source`:
  `callback` (ADR 0031, unchanged) or `lead`.
- For `lead`, **consent replaces prior contact** and nothing else moves. The fact is
  `consent`: the lead has a `consent_records` row whose source is not `none`, and the list
  it came from carries the importer's attestation. Without it the refusal is `NO_CONSENT`.
  KYC, caller ID, the agent, the destination, both do-not-call lists, the calling window,
  the paid pack, credits, the daily cap and "already ringing this person" apply as written.
- **No route takes a typed destination for dialing.** The destination is always the phone of
  a lead row. `POST /leads` creates a lead; the dialer, not the request, decides to ring it.
- **The legal calling window is still judged in every zone of the destination's country**
  (ADR 0031 §4). A lead's own time zone and the list's window can only narrow that; they
  never widen it. CRM §15 reads "lead TZ derived from number/state" as the legal test; that
  is the area-code trade ADR 0031 declined, and it stays declined until counsel says otherwise.
- **A refusal is recorded on the lead** (`lead_activities`, type `rule`) as well as in
  `audit_log` `call.outbound_blocked`, so the card explains itself. Nothing else is written
  and the platform is not asked.
- **A dial is an `outbound_calls` row** like a callback: the same idempotency key, the same
  write-off of an unanswered placement, the same `MintSlot`. `outbound_calls` gains `source`
  and `lead_id`; `source_call_id` becomes nullable (a lead dial returns no call).
  `dial_attempts` is the lead's side of the story (attempt number, outcome, next retry) and
  points at the `outbound_calls` row when one was placed; a `declined` attempt has none.
- **Daily caps are per source.** Callbacks keep `outbound.daily_caps`. Lead dials count
  against a cap of their own in the pricing config (CRM §11), under the same
  `outbound:<ws>` lock, over `outbound_calls` rows of that source.

### 2. The LLM reads a call after it ended, never during it

- ADR 0009's scope becomes "generation, and reading a finished call's transcript". The
  in-call model is still the platform's.
- It goes through `PromptProvider` (a new method, a scripted stand-in for tests) and its
  output passes a zod gate in `@portal/schemas` before anything is written, as
  `generatedPrompt` does. The CRM §5.6 guard rails are code, applied after the parse.
- It runs on a queue of its own, so a slow model never delays a `calls` write-behind or a
  webhook that moves credits (the reason `prompting` is separate, ADR 0012 §6).
- **It moves no credits.** `call_ended` remains the only event that bills.
- Cost is one model call per reached call; it gets a COGS line when the processor is built.
- The §16 exit bar (85 % agreement with a human on 20 transcripts) is measured before the
  processor ships. No labelled transcripts exist yet.

### 3. Names that already exist are reused (estimate A10)

| Spec says | We have | Used |
| --- | --- | --- |
| `tenants.outbound_enabled` | the `outbound_calls` flag + `tenants.kyc_status = verified` | ours; no column |
| `phone_numbers.verified_caller_id` | `phone_numbers.caller_id_verified_at` / `_via` | ours |
| `dnc_entries` with a nullable tenant = global | `dnc_entries` (workspace) + `blocklists` type `phone` (platform) | ours |
| `contacts.dnc`, `dnc_reason`, `dnc_at` | a `dnc_entries` row for the contact's phone | ours; no columns |
| Redis `dialq:{tenant}:{list}`, `active_out:{ws}` | Postgres `call_queue`; `active:{ws}` + `MintSlot` | ours |

One do-not-call list means a number added from a D2 call stops the dialer too, and a lead's
"stop calling" stops a callback. A contact's do-not-call state is read by its phone.

### 4. The data model

Seventeen tables, as CRM §12 names them: `funnel_templates` (global, staff-managed),
`funnels`, `stages`, `contacts`, `lead_lists`, `leads`, `intake_channels`, `import_jobs`,
`import_rows`, `call_queue`, `dial_attempts`, `stage_history`, `review_items`,
`lead_activities`, `tasks`, `playbooks`, `consent_records`. Columns on existing tables:
`calls.lead_id`, `calls.dial_attempt_id`, `agents.funnel_id`,
`agent_versions.playbook_version`, and the two on `outbound_calls` above.

- **Every workspace table carries `tenant_id`**, including the ones the spec keys through a
  parent (`stages`, `import_rows`, `dial_attempts`, `stage_history`, `review_items`,
  `lead_activities`, `intake_channels`, `consent_records`). One policy shape for all of
  them, and no join inside a policy on the dialer's hot tables.
- **`stage_history`, `lead_activities` and `consent_records` are append-only**, enforced
  twice as the ledger is: no `UPDATE` or `DELETE` for the customer role, and a trigger for
  everyone else. An undo is a new row. They are what answers "why was this person called" in
  a dispute. **One change is allowed, to the admin role only**: clearing the columns that
  quote a caller (`stage_history.evidence_json` and `reason`, `lead_activities.payload_json`),
  because §17 retention purges the transcript those quotes came from. The trigger
  (`app.reject_history_rewrite`) refuses any other column and any new value.
  `consent_records` has no exception. Nothing clears them yet; the retention job is extended
  when the post-call processor starts writing evidence.
- **A lead is soft-deleted** (`deleted_at`), like an agent: calls and history reference it.
  A funnel is archived, never deleted. A stage can be deleted only while no lead and no
  history row references it (the foreign key refuses).
- **One live lead per contact per funnel** is a partial unique index (`status` open,
  unreachable or bad_number, and not deleted), not a service check. See §7 for why a parked
  lead counts.
- **One contact per phone per workspace** (`unique (tenant_id, phone_e164)`).
- **An import row is written once**: `unique (import_job_id, row_no)`, and
  `import_rows.lead_id` is what makes the commit idempotent (CRM §14.1).
- **A lead has one live queue entry**: a partial unique index on `call_queue (lead_id)`
  where the state is `queued` or `dialing`. Two ticks cannot both hold the same lead.
- **One post-call judgement per call**: `review_items (call_id)` unique where present, and
  `stage_history` rows of a call are written in the transaction that marks it processed.
- **Stage keys, not stage names, are what the model and the CSV are matched on**: a stage
  has a stable `key` unique in its funnel; a rename does not orphan history.
- **Two things the spec's table list does not have, added because the spec needs them**:
  `not_now` as a `lost_reason` (CRM §5.5's enum omits it, while §5.5, A.1 and A.2 key the
  hand-off to re-engagement on it), and `leads.stuck_blocker` (the stage × blocker report of
  CRM §5.9 has nowhere else to read it from once call evidence is cleared).
- Statuses are Postgres enums where a wrong value would dial or bill someone
  (`leads.status`, `call_queue.state`, `dial_attempts.outcome`, `stage_history.decision`);
  text elsewhere.

### 5. The eleven §17 questions: the defaults built on

| # | Question | Default used |
| --- | --- | --- |
| 1 | Module name | **Leads** in the portal, "funnel" for the stages. `leads` is the backend module. |
| 2 | Templates in P1 | Four: `inbound_lead`, `outbound_list`, `quote`, `appointment`. |
| 3 | Inbound Lead stages | Appendix A.1 as written; "Reached" stays its own stage. |
| 4 | Automated intake in P1 | Email-in only. It is new infrastructure (the spec's "already used for support tickets" is not true of this codebase). |
| 5 | Cadences and stuck thresholds | Inbound 15 min → 2 h → next morning; outbound 2 h → 1 d → 3 d; 4 attempts; stuck at 2 touches / 7 days. |
| 6 | Auto-apply threshold | 0.80; a regression always goes to review. |
| 7 | Plan limits | CRM §5.10 and §11 as written, in the pricing config; Starter may dial (≤ 100 a day, one funnel) after KYC. |
| 8 | Voicemail | Hang up. |
| 9 | Inbound calls create leads | On, into the default funnel. |
| 10 | Counsel's items | **Not ours to decide.** Consent attestation wording, calling-hour floors, the registry scrub provider, the recording line for outbound. Placeholders ship; dialing stays off. |
| 11 | Caller ID | A verified caller ID is required (already true). No fee: ours is free for a bought number (ADR 0031 §1). A paid platform product is not built. |

### 6. Two switches

- Feature flag **`leads`** (default off, rollout 0): the module's routes and the nav entry.
- The existing **`outbound_calls`** flag still gates every dial. Import, funnels and the
  board work without it; the dialer does not.
- Kill switch **`pause_outbound`** (SA12 "Pause all outbound") arrives with the dialer.

### 7. Eight places where the spec is wrong, silent or out of date (decided 4 Dec)

1. **`not_now` is a lost reason.** CRM §5.5's enum omits it; §5.5, A.1 and A.2 key the
   hand-off to re-engagement on it, and §8's outcome list has it. "Not interested" stops for
   good; "not now" is called again later.
2. **Lost, unreachable and bad number do not overlap.** The spec has `unreachable` both as a
   status and as a lost reason and does not say which a lead out of attempts gets. Built:
   `lost` = a person decided, always with a reason, and only a lost lead has one (a check);
   `unreachable` = attempts ran out with no conversation; `bad_number` = the number does not
   work. The last two are parked: the lead stays in its stage, dialing stops, and it reopens
   when the person calls in or appears in a new import, which is why a parked lead still
   holds the one-per-contact place. Someone who never answered refused nothing, and counting
   them lost would inflate drop-off and hide the reach rate. `wrong_number` stays a lost
   reason (someone answered who is not the lead). A funnel may still choose to move
   unreachable leads to Lost; off by default.
3. **Email-in is the last item of P1.** It is new infrastructure, not reuse (CRM §6.3 is
   wrong about support tickets), and it is an entrance that ends in phone calls: a sender
   address can be forged. It ships with the token in the address *and* a passed SPF/DKIM
   check on the sender. Design partners start on manual upload.
4. **The outbound agent books on the call when the workspace can** (calendar connected,
   booking settings saved, ADR 0050–0052), and falls back to the spec's preferred time plus a
   task when it cannot. CRM §1 calls live booking out of scope; it has since been built. A
   confirmed `bookings` row is evidence of our own for the move to Appointment. Booking is new
   appointments only: "Rebook" makes a new one and cannot move or cancel the old one.
5. **No caller ID fee** (CRM §11, §17 #11). Verification is required and free.
6. **Whether a bought number can dial Canada is tested before the dialer is built.** The
   platform's docs say US only; the spec's examples are Montréal numbers. If it cannot,
   Canadian leads are dialed from a customer's own SIP number only, and the import says so
   before it starts. Not yet run: it is a real call and needs spend approval.
7. **The dial queue and the caps are Postgres rows** (§3 above); Redis holds live lines only.
8. **The companion specs** (portal v0.4, admin v0.2) are not in the repo. Appendix D is
   treated as the whole delta until the owner supplies them.

### 8. Funnels and stages (built 4 Dec)

- **The default funnel is made on the first read of funnels**, from `inbound_lead`, not at
  workspace creation: workspaces that predate the module get one the same way.
- **One shape rule**, `funnelProblems()` in `@portal/schemas`, checked on every stage write
  against the whole funnel: 3 to 12 stages, at least one open, exactly one Won and one Lost
  and both last, a goal and an exit criterion on every open stage.
- **Won and Lost come with the funnel.** They can be renamed, never deleted or retyped, and
  a new stage is always open. The spec lets a stage's type be set freely; fixing it removes
  every way to end up with no terminal stage.
- **A stage is soft-deleted** (`stages.deleted_at`). The spec says "delete only if empty",
  but history references a stage for ever, so a hard delete would be refused for any stage
  that ever held a lead.
- **Where CRM §5.3 and Appendix A list different stages, Appendix A wins** (outbound list:
  no separate "Reached"; appointment: "Showed" is the renamed Won stage, since an open stage
  needs a goal and "Showed" has none).
- **The module is behind the `leads` flag** (`403 LEADS_DISABLED`).
- Plan limits on funnels, stages and fields (CRM §5.10) are not enforced yet; they arrive
  with the plan-limits work, in the pricing config.

### 9. The departures from the spec, reviewed (7 Dec)

The ClickUp Leads tasks were aligned with the CRM spec on 7 Dec, which put each departure
above back on the table. Each was checked again for whether it is the better product, not
only the easier build. These are owed the spec owner's sign-off as spec amendments.

| Spec says | Built | Why | Verdict |
| --- | --- | --- | --- |
| `contacts.dnc`, `dnc_reason`, `dnc_at` (§12) | a `dnc_entries` row for the contact's phone | The spec keeps do-not-call in three places: `contacts.dnc`, `dnc_entries` (§12) and the SA11 global blocklist (Appendix D). Click-to-call already reads `dnc_entries` + `blocklists`. | Keep. Two lists is a number blocked in one and dialled from the other: a TCPA/CRTC complaint. |
| Redis `dialq:{tenant}:{list}`, `active_out:{ws}` (§14.3) | Postgres `call_queue`; `active:{ws}` + `MintSlot` | §12 defines `call_queue` as a table with state, `due_at` and a position index; §14.3 contradicts it. Redis is a container on the EC2 box: a restart or an eviction loses the order, and the order is the product. A separate `active_out` lets inbound plus outbound pass the plan cap. | Keep. The cost is a 10 s indexed read. |
| `tenants.outbound_enabled`, `phone_numbers.verified_caller_id` (§12) | the `outbound_calls` flag + `kyc_status`, `caller_id_verified_at` | Built and tested in D18, staff-only by trigger. §15 derives `outbound_enabled` from `kyc_status = approved`, so a column is a copy that drifts. | Keep. Names only. |
| `dnc_entries` with a nullable tenant = global (§12) | `blocklists` type `phone` | Staff already manage `blocklists` (SA12), Appendix D has SA11's blocklist feed DNC, and a tenant-less row in an RLS table needs a policy exception. | Keep. |
| a stage's type can be set (C6) | Won and Lost come with the funnel; a new stage is open | §5.1: "exactly one Won-type and one Lost-type terminal stage (both may be renamed)". A free type change passes through a funnel with no Won or two, and funnel conversion and the lost rule read those stages. | Keep. The only loss is turning an open stage into Won; renaming covers it. |
| delete a stage "only if empty; else move leads to…" (C6) | soft delete, `409 STAGE_HAS_LEADS` while it holds a lead | `stage_history` is append-only and references a stage for ever, so a hard delete is refused for any stage a lead ever passed. | Soft delete stays. **Incomplete**: "move leads to…" (move them, then delete, in one action) is owed and belongs to the builder work. |
| 11 §17 decisions, the owner's | the spec's own recommended option each (§5 above) | Waiting would have blocked the schema; only #2 and #3 shape seed data, the rest is config. Two judgement calls: stuck at 7 days (§17 #5 says 5–10, §5.7 says 7) and no caller-ID fee (#11). | Low risk, **not settled**: #7 (plan limits, whether Starter dials) and #11 (the fee) are revenue decisions for the owner. |

Three of these (do-not-call, the queue, the stage types) are contradictions inside the spec,
not disagreements with it.

### 10. The leads API (built 7 Dec)

CRM §13's Leads row, for C1 (board and table) and C2 (lead detail). Behind the same `leads`
flag. Decided while building it, each owed the spec owner's sign-off like §9:

| Spec says | Built | Why |
| --- | --- | --- |
| `POST /leads/:id/call-now` (§13, C1, C2) | **not built** | Nothing consumes `call_queue` yet. A "call now" pressed before the dialer exists would be a queued row that rings the person whenever the dialer ships, days or weeks later. It comes with the dialer and goes through `decideOutbound()` there. |
| "Merge with…" (C2), no semantics | the duplicate must be in the same funnel; the survivor (open or parked) keeps its values and takes the duplicate's only where it has none; the duplicate gets `merged_into_id` and `deleted_at`, and its timeline is read on the survivor's | A merge across funnels is a hand-off. Soft retirement keeps the duplicate's calls and history readable. **Consent moves only between leads of one contact**: consent is given for a phone, and a merge of two numbers must not make the second one callable. |
| "Hand off" linked both ways (§5.5) | one column, the new lead's `previous_lead_id`; the source reads it back as `links[].relation = next` | No second column to keep in step. The same column is the re-entry link, which is the same relation. |
| `GET /leads` "board grouping by funnel" | `GET /leads` (table) and `GET /leads/board` (columns, counts, first cards) | Two response shapes, two routes: one typed contract each. A column's next cards are the table route filtered to its stage, with the same sort. |
| "Notes on the timeline" (C2), no route in §13 | `POST /leads/:id/notes`, a `lead_activities` row of type `note` | The timeline is `lead_activities`; a note is one more entry, append-only like the rest. |
| `dnc_entries.source` `lead_request/manual/admin` (§12) | `call / manual / lead` | §3 kept our list; `lead` is a number marked from a lead's card. |
| a manual move of a parked lead (unspecified) | it stays parked between open stages; Won and Lost close it; a move out of Won or Lost reopens | Parked means the number did not answer or does not work (§7 #2). Moving the card is not evidence it now does. |
| bulk actions (C1), no semantics for a partial failure | each lead in its own transaction, judged as its single route judges it; refusals come back in `skipped` | One lead that needs a reason, or already has a lead in the target funnel, must not undo or block the other 499. |
| plan "Leads stored" (§11) | **not enforced yet** | With the funnel limits (§8), in the pricing config. |

A viewer reads every lead with the phone masked, and a viewer's search never matches phone
digits: a masked column that can be searched would just be a slower way to read the number.

## Alternatives considered

- **A second gate function for leads.** Two lists of rules drift; the D18 addenda are five
  findings of exactly that kind inside one function.
- **The spec's Redis dialer queue.** A restart or an eviction loses who is due and in what
  order, and order is the product. The cap is a row count for the same reason (ADR 0031).
- **`dial_attempts` only, no `outbound_calls` row for a dial.** It would need its own
  idempotency, unconfirmed-placement and "already ringing" rules, which exist and are tested.
- **Do-not-call columns on `contacts`.** A second list to forget to check.
- **Tenant isolation through the parent row** (as `agent_versions` does). Fewer columns, but
  a policy with a join on tables the dialer reads every ten seconds.
- **Waiting for the owner's answers before any schema.** The defaults are the spec's own
  recommendations; each lives in config or a template, not in a table's shape, except #3
  (stage rows) which is seed data.

## Consequences

- Migration `20261204090000_leads_module`; Prisma models; the RLS matrix and the append-only
  suite cover the new tables (`backend/db/test`).
- `decideOutbound()`, the lead source, the lead cap, `NO_CONSENT` and call-now are built
  with the dialer, not here. Until then nothing can dial a lead: there is no code path.
- The leads API (§10): `modules/leads/leads.service.ts`, exit check
  `test/d27-leads.e2e.test.ts` and `shared/schemas/src/lead-records.test.ts`.
- **Still open and outside engineering**: counsel on §17 #10 and on ADR 0031 §3–§4; whether
  a platform-bought number may dial Canada (its docs say US only) — the P0 live tests.
- The P0 live tests and the 20-transcript accuracy run cost money (real calls, real model
  calls) and need the `outbound_calls` flag on for a staff test workspace.
- The spec's P2/P3 items (re-engagement and inbound-call templates, scheduled fetch, the
  drop endpoint, the hosted form, voicemail drop, SMS/email steps) have tables that can hold
  them (`intake_channels.type`, `funnel_templates`) and no code.

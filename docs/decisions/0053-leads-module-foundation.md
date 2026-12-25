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
8. **The companion specs** (portal v0.4, admin v0.2) are on the developer's machine
   (`docs/voice-agent-portal-spec.md`, `docs/super-admin-spec.md`) and not committed to the
   shared repo; an earlier version of this line said they were missing (corrected 8 Dec).
   Checked against Appendix D, admin SA5 holds three things Appendix D does not list, each
   owed with the dialer: the outbound policy settings (default cadence and attempts, stuck
   thresholds, the auto-apply default, the outbound share of concurrency), the per-dial
   attempt fee, and the inbound reserve on outbound concurrency. The admin spec's header
   cites CRM spec v0.1; the repo holds v0.2.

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
- Plan limits on funnels, stages and fields (CRM §5.10): §11 below (7 Dec).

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
| plan "Leads stored" (§11) | enforced on create and hand-off since 7 Dec (§11 below) | With the funnel limits, on the pack. |

A viewer reads every lead with the phone masked, and a viewer's search never matches phone
digits: a masked column that can be searched would just be a slower way to read the number.

### 11. Plan limits (built 7 Dec)

CRM §5.10 and §11 "Leads stored", enforced by the API.

- **The limits ride on the pack**, as the spec's "SA5 Packs" says: `pricingPack.leads` and
  `trial.leads`, a `leadLimits` block (`max_funnels`, `max_stages_per_funnel`,
  `max_capture_fields_per_funnel`, `max_leads`, `handoff_rules`, `time_rules`). The two
  gates are booleans in that block and not `feature_gates` entries: a gate missing from a
  list reads as "off", and every pricing version published before today would have switched
  hand-offs and time rules off for Growth and above.
- **A pack without the block takes `DEFAULT_LEAD_LIMITS` for the workspace's own tier**:
  the spec's two tables as written. A published pricing version is never rewritten, so this
  is what applies until staff publish a version that carries the block. Trial (= Starter's
  row) and Volume (= Pro's row) are not in the spec: a proposal, the owner's to confirm.
- **Read for the tier the workspace is on now**: `PlatformConfigService.leadLimitsFor()`
  reads the tenant row on every call and caches nothing per workspace. A downgrade binds
  the next request, and the next tick of a job that asks.
- **Only growth is refused** (`funnelLimitProblems(limits, before, after)`, pure, in
  `@portal/schemas`): a funnel over a limit, after a downgrade or because its template came
  that way, can be edited, shrunk and saved. `400 PLAN_LIMIT` with the field, the status
  every other plan limit of the API answers.
- **Fields are counted by distinct key across the funnel.** `inbound_lead` has eleven
  entries and ten keys (`location` sits on two stages and is one field of the card); counted
  by entry the funnel every workspace is given would be over Starter's ten.
- **A time rule or an automatic hand-off is gated when it would run, not when it is stored.**
  `inbound_lead` carries a no-show time rule (Appendix A.1) and Starter has none: the rule
  stays on the stage, a new or changed one is refused, and the `time-rules` and `handoffs`
  jobs must ask `leadLimitsFor()` for each workspace as they run and skip a workspace whose
  plan has none. Both jobs do (§15).
- **"Hand-off rules" means the automatic ones**: a funnel's `handoff_rules`, a stage's
  `call_behaviour: handoff`, a stuck playbook's `action: handoff`. The card's manual
  "Hand off" is not a rule and has no gate.
- **Counts are taken under a lock**: `funnels:<ws>` for a new funnel (active funnels only;
  archived ones are history), `leads:<ws>` for a new lead (every stored lead, closed ones
  too; deleted and merged ones are gone). The workspace's first funnel is never refused.
- `GET /funnels` answers `limits` and `usage` for the builder.
- **Not in this step**: the console's pack editor has no inputs for the block (a pricing
  draft keeps it when it is there), per-workspace overrides for a custom deal, the import's
  row cap (§6.1) and the intake-channel gates (§11), which arrive with the things they limit.
- **Owed before the dialer ships**: `DEFAULT_OUTBOUND_DAILY_CAPS` is ADR 0031's callback
  figures (Starter 20, Growth 50, Scale 150, Pro 400). CRM §11 and §5 #7 above say
  100 / 500 / 2,000 / 10,000 for lead dials. The dialer must not go out on the callback
  figures by accident: one cap or two is a decision to take then.
- Dev: `pnpm --filter @portal/api leads:plan <workspace_id> <tier>` puts a workspace on a
  tier (a new one is on trial, one funnel).
- Exit check: `shared/schemas/src/leads.test.ts`, `config.resolve.test.ts`, and the
  "plan limits" / "leads stored" cases of `test/d26-funnels.e2e.test.ts` and
  `test/d27-leads.e2e.test.ts`.

### 12. Stuck detection (built 7 Dec)

CRM §5.7 and §14.5 `stuck-detector`, hourly (`50 * * * *`, under `lock:schedule:stuck-detector`).

- **The verdict is one pure function**, `stuckVerdict()` in `@portal/schemas`, in the spec's
  order of usefulness: a required field still unknown after two conversations at the stage
  (`missing_field`), then the stage's `stuck_touches` (the funnel's where the stage sets
  none), then its `stuck_days`. The spec's fourth rule, the same objection in two calls,
  needs the calls read and belongs to the step that reads them.
- **A blocker is never invented.** `leads.stuck_blocker` is `missing_field:<key>` or null.
  A lead that sat for days with no conversation is stuck on nothing that can be named, and
  the stage × blocker report (§5.9) must not be fed a guess. The New stage is in the days
  rule like every other open stage.
- **The flag is the claim**: a conditional update on `stuck = false` at the same stage, in
  one transaction with the playbook's writes and the `lead_activities` row (`type: stuck`).
  A tick run twice, or two workers past the schedule lock, flag a lead once and run its
  playbook once. One lead that cannot be written is logged and tried again next hour.
- **The playbook runs once, as the flag is raised**, and only the stage's own
  (`stages.stuck_playbook_json`). A stage without one is flagged and nothing more: the
  spec's `default_rules` has no playbook, so none is assumed.
  - `task`: one `tasks` row for the lead's owner (`origin: stuck`, deduped on lead, stage
    and the moment the lead entered it), titled by `stuckTaskTitle()` from `{{lead_name}}`,
    `{{stage}}` and `{{blocker}}`; an empty blocker takes the joining word before it along.
  - `mark_lost`: the funnel's Lost stage with `lost_reason: other` for every verdict, the
    words ("Stuck: 8 days at this stage") in `stage_history.reason`, actor `system`, queued
    `call_queue` rows cancelled, the flag cleared. §5.5 has no reason for "went quiet", and
    `not_interested` would put words in the person's mouth.
  - `handoff`: only `next_action_type = handoff` and the date (`after_days`) are kept. The
    daily `handoffs` job makes the new lead and asks the plan again when it does. A plan
    without hand-off rules (asked now, `leadLimitsFor()`) is `handoff_not_in_plan`: flagged,
    nothing scheduled.
  - `retry_alternate`: the approach is kept on the activity row. Nothing is queued: there is
    no dialer, and a `call_queue` row written today would ring the person the day it ships.
- **One bell row per workspace per hour** (`leads_stuck:<ws>:<hour>`, `in_app`, `{count}`),
  through `NotificationsFeedService.record()`. No email. The kind is not in
  `notificationKind` yet, so the bell does not list it until the Leads screens give it words.
- A workspace with the `leads` flag off is skipped and keeps its rows. Parked, closed,
  deleted and merged leads, and leads of an archived funnel, are never examined.
- A manual move already clears the flag (§10); the lead can be flagged again at the new stage.
- The `leads` module now imports `notifications`, and `scheduled` imports `leads`.
- **Not in this step**: `stuck_since` shown anywhere, the C3 stuck filter's screen, the
  `handoffs` job, the same-objection rule, an email.
- **`mark_lost` closes nothing in two cases** (8 Dec, review; `lostWithheld()`): a lead with
  `manual_hold` set (CRM §5.5: a manual move pauses automatic movement until the next touch)
  and a lead with no conversation at the stage (`touches_in_stage = 0`). The second is a
  departure from §5.7 as written, which counts days alone: with no dialer every lead at such
  a stage would be closed after `stuck_days` without anyone having spoken to it, and "lost"
  means a person decided (§7). Both are flagged with action `none` and
  `mark_lost_withheld` on the activity row. **Owed the spec owner**: whether days alone may
  close a lead once the dialer exists.
- **A workspace that fails is logged and skipped** (8 Dec): the flag read, the scan and the
  bell row are caught per workspace, and leads flagged before a failure still get their bell row.
- Exit check: `pnpm --filter @portal/api test:e2e test/d28-stuck-leads.e2e.test.ts` (17) and
  the `stuckVerdict` / `stuckBlocker` / `stuckTaskTitle` cases of `shared/schemas/src/leads.test.ts`.

### 13. The stage decision's guard rails, and "Test with a transcript" (built 7 Dec)

CRM §5.5, §5.6, Appendix C and C6's "Test with a transcript". No lead is moved by a call
yet: this is the judgement the post-call processor will use, and the one route that shows it.

- **The model suggests, `judgeDecision()` decides** (`shared/schemas/src/lead-decision.ts`,
  pure). The model's answer first passes `modelCallReading`, which repairs or empties each
  part alone. Then, in order:
  - a call nobody answered decides nothing and writes no field (§9.3);
  - a do-not-call request is Lost with reason `dnc`, whatever else was decided;
  - **a quote that is not in the transcript is not evidence** (`quotedInTranscript`: words
    compared, case and punctuation ignored, at least two words). With none left the
    decision waits for a person. The spec asks for "verbatim snippets"; this is what holds
    the model to it;
  - an advance needs every required-to-exit field of each stage the lead leaves, from the
    card or this call. Missing at the lead's own stage: it stays. Missing at a later one:
    **the move stops at that stage** rather than being cancelled (the spec says only when a
    skip is allowed);
  - a stage key that is not a live stage of the funnel, or lies the wrong way, is no move;
  - Lost needs a reason of §5.5's list, else it waits for a person;
  - **a move back and a move to Won always wait for a person** (§17 #6 for the first; the
    second decided 7 Dec: code cannot check that a purchase was "explicitly confirmed");
  - anything left is applied only at or above `funnels.auto_apply_threshold`.
  A field update is kept only for a capture field of the funnel, in that field's type, and
  is "unconfirmed" below the threshold or without its quote.
- **The model is asked only for what the decision needs**: outcome, summary, sentiment,
  field updates, objections, the do-not-call flag and the stage decision. Appendix C's
  commitments, callback and next action are the processor's and are added with it. Skipped
  stages are worked out by code from the stages' order, never taken from the model.
  `unreachable` and `dnc` are not reasons the model may give: attempts and the flag set them.
- `PromptProvider.readCall()`: the generation model (ADR 0009's scope as amended in §2),
  one structured call, 20 s, every schema property required and empty meaning "nothing".
  The scripted provider reads a transcript by three fixed rules.
- **`POST /funnels/:id/test-decision {transcript, stage_id}`** (`TestDecisionService`):
  owner, admin or editor with a verified email; behind the `leads` flag; refused under
  `pause_generation` and for a paused workspace; a transcript of 20 to 30,000 characters;
  20 an hour per workspace (`ratelimit:test-decision:{ws}`), counted only when the model
  answered; every provider failure a `503` in our words. It reads the funnel, closes the
  connection, asks the model, and writes nothing. The transcript is never logged or stored.
  The card is taken as empty, so only what the transcript gives counts.
- **Past calls are not offered** (`call_id` in CRM §13): §16 puts "on past calls" in P2.
- The `leads` module now imports `prompting` for the provider.
- **Measured on the real model, 7 Dec** (`pnpm --filter @portal/api verify:test-decision`,
  six fictional calls against `inbound_lead`, `claude-sonnet-5`): all six judged as a person
  would, about 3,300 tokens in and 200 to 600 out, 2.8 to 6.1 s, about 1 cent a call
  ($0.058 for the run). Six calls are a smoke test of the schema and the wording, not the
  §16 bar: 85 % agreement with a person on 20 labelled transcripts is still owed before
  anything moves a lead by itself.
- **Not in this step**: the `lead-postcall` job, the review queue's routes, "Undo", the
  same-objection stuck rule, `GET /funnels/:id/playbook`, the screen.
- **What counts as evidence, tightened 8 Dec** (review, before `lead-postcall` uses it):
  a quote is looked for in the caller's turns only when the transcript has an agent label
  (`callerWords`; unlabelled text is read whole), on whole words, never across two turns, and
  not where the word before it is a negation ("want to go ahead" in "I don't want to go
  ahead"). A field update opens a stage's exit only when its own quote passes that check; a
  low confidence still counts as present (§5.6). An `attempt_outcome` that is not one of
  ours is read as `failed`, which decides nothing, where it used to be read as `reached`.
- Exit check: `shared/schemas/src/lead-decision.test.ts` (23) and
  `pnpm --filter @portal/api test:e2e test/d29-test-decision.e2e.test.ts` (10).

### 14. The funnels screens (C6): what was settled before building (7 Dec)

8 Dec, review: deleting a stage with `move_to` moves at most 5,000 leads in one request
(`STAGE_MOVE_MAX`, in chunks, its own 30 s transaction timeout; more is `409
STAGE_HAS_LEADS` asking for some to be moved from the list first) and sends each moved lead's
`stage_changed` frame after the commit. A funnel's counts, lists and conversion are read for
the funnels asked about, not the workspace.

The CRM spec is the source of truth for C6. Decisions taken with the owner before any screen:

- **The funnels list says what the spec's row says** ("6 stages · 2 lists · agent Sophie v4 ·
  11% conv"). `funnelResponse` gained `list_count`, `agent` and `conversion`, on every route
  that answers a funnel. Nothing was removed.
  - `list_count`: the funnel's `lead_lists` rows, archived ones left out. The spec does not
    say whether an archived list counts; a funnel's own archive is "history, not active"
    (§5.1), and the same reading is used here. **An assumption.**
  - `agent`: `{id, name, version_no, published, playbook_version}` or null. The version is
    the published one, because that is the one the dialer rings leads with (§14.3
    `latest_published`); before a first publish it is the newest draft with
    `published: false`. A deleted agent reads as none.
  - `conversion`: CRM §5.9 "leads reaching Won ÷ leads entered" over the leads created in
    the last 30 days (`FUNNEL_CONVERSION_DAYS`; C1's header names the same figure "Conv.
    30d"), cohort by entry date as §5.9 does for stage conversion. "Reached Won" is a
    `stage_history` row into a Won stage or `status = won`, so a deal reopened later still
    counts. Deleted and merged leads are not counted. No lead entered = `null`, never 0 %.
    One SQL aggregate per request, not one per funnel.
- **Which column links an agent to its funnel is not decided.** CRM §12 names both
  `funnels.agent_id` and `agents.funnel_id` and does not say which is the source of truth,
  whether the agent can be changed or removed, or what a deleted agent leaves behind. The
  list *reads* `funnels.agent_id`, which `funnelResponse.agent_id` already answered; nothing
  writes either column. **Owed the spec owner before the outbound-agent work.**
- **No agent picker.** §8: one outbound agent per funnel, made in the wizard from
  `lead_followup` / `appointment_outbound`; §5.8: an inbound receptionist is never attached
  to a funnel. Those templates, the wizard link and `POST /agents/:id/generate {mode:
  stage_playbook}` are the outbound-agent step, not this one. Until then the list says "No
  agent yet" and "Create agent" explains that the setup is not available.
- **"Set type (one won, one lost)" is a swap** (C6, read with §5.1), not the contradiction
  §9 above called it: an open stage becomes the Won (or Lost) stage and the old one becomes
  open. Allowed only while the old terminal stage has never held a lead or a history row;
  otherwise `409 STAGE_HAS_HISTORY` "This stage has lead history and cannot be changed. You
  can rename it instead." No lead is moved and no history rewritten. Built 7 Dec as
  `PATCH /funnels/:id/stages/:stageId {type: won | lost}` (`swapTerminal`). **Stricter than
  the decision in one way:** the *chosen* stage must have no lead or history either, or
  leads that once sat in an ordinary stage would read as won. The old terminal stage needs
  a goal and an exit criterion first (422 on `type`), because it becomes an open stage.
- **"Leads" in the nav opens the funnels list until the C1 board exists**; the board takes
  `/app/leads` when it is built, and the nav item must be repointed then.
- Time rules and hand-off rules are editable in C6. They were labelled as not running until
  the `time-rules` and `handoffs` jobs existed (§15, 8 Dec); only a stage's "hand off" call
  behaviour still carries the label.

**Built 7–8 Dec** (portal `/app/leads/funnels/`, `?id=&stage=` through `funnelPath()`):

- **"Move leads to…" before a stage delete** is `DELETE /funnels/:id/stages/:stageId?move_to=`.
  The target must be another *open* stage of the funnel (422 on `move_to`): moving held
  leads into Won or Lost would close them without a decision or a lost reason. **An
  assumption**; C6 says only "move leads to…". Each lead gets a `stage_history` row
  (`manual`, reason "The stage "X" was removed.") and a timeline row; status and
  `manual_hold` are left alone. Without `move_to`, a stage holding leads is still
  `409 STAGE_HAS_LEADS`.
- **"Preview agent playbook"** is `GET /funnels/:id/playbook` → `stagePlaybook()`
  (`modules/prompting/stage-playbook.ts`, pure): the open stages in order with goal, exit
  criterion, details to capture and must-not. It prints the exit criterion as written; the
  rewording into agent instructions is the generation step's job (§5.8), which is the
  outbound-agent work. No model call, nothing stored.
- **The screens**: the list (`FunnelsList`, the C6 row, archive, make default, new from a
  template) and the builder (`FunnelBuilder`: the stage strip with drag by `@dnd-kit` and
  step buttons, every §5.4 stage field, the funnel settings, playbook preview, "Test with a
  transcript", "Create agent" or "Publish agent" with the changed-stages warning). Edits are
  drafts until Save, which sends only what changed (`stagePatch`, `settingsPatch` in
  `src/dashboard/funnels-view.ts`). Checked in a browser at desktop width, at 390 px and in
  Arabic; "Test with a transcript" was opened but not run there (it costs a model call).
- **The stuck-leads notification** is a real kind now (`leads_stuck` in `notificationKind`)
  and has a row in the bell, linking to the funnels list until the board exists.
- **"Create agent" explains, it does not create**: the dialog says outbound agents are not
  available yet. When the outbound-agent step lands it becomes the real action.

### 15. Time rules and hand-offs run (8 Dec)

Two schedules, both in `LeadRulesService` on `adminDb`: `time-rules` hourly (`55 * * * *`)
and `handoffs` daily (`45 4 * * *`), CRM §14.5. Each asks `leadLimitsFor()` per workspace as
it runs and skips a workspace whose plan has no such rules or whose Leads is off.

**Time rules (CRM §5.4, §5.5).**

- A rule is due at the card field's instant plus `after_hours` (`timeRuleDue()`, pure,
  `shared/schemas/src/lead-rules.ts`). A date alone is the start of that day in the
  workspace's zone; a time with no offset is the workspace's wall clock; anything else
  ("Friday at 3") is not a date and the rule does nothing. Never guessed.
- "Unless the lead moved on" is read as: the lead is still open at the rule's stage.
- **Once per lead, stage and date.** A task carries `time_rule:<lead>:<stage>:<due>` as its
  `dedupe_key`; a move is found again by its `stage_history` row (`decision: time_rule`, the
  due instant in `reason`). A new date on the card is a new turn.
- A task is for the lead's owner, due now, `origin: time_rule`, titled by `ruleTaskTitle()`.
- **A move goes to an open stage only.** CRM §5.5 gives Won to an explicit confirmation and
  Lost to a refusal, a disqualifying fact or a person; a clock is none of them. A rule naming
  Won, Lost or a stage the funnel no longer has does nothing, and the builder no longer
  offers them. *Reading, owed the owner.*
- **A time rule moves a lead placed by hand.** `manual_hold` pauses the AI's judgement
  (§5.5); a time rule is the workspace's own rule, and until the post-call job exists every
  lead is placed by hand. *Reading, owed the owner.*
- No notification: tasks have no screen yet (C9).

**Hand-offs (CRM §5.5, §5.7).** Two sources, one path (`handOff`), which makes the checks
of the card's "Hand off" under the same `leads:<ws>` lock: target funnel active and another
funnel, not on `dnc_entries`, no live lead for the person there, room under `max_leads`.
The new lead is made by `createHandedOffLead()`, which the card's route now uses too.

- **Funnel rules**: a Won or Lost lead at `from_stage_id`, its `lost_reason` among the
  rule's (none named = any), `after_days` since it entered the stage (`dueHandoffRule()`,
  the first rule that fits). It starts at the rule's stage when that is still an open stage
  of the target, else the target's entry stage.
- **A lead that already has a successor is finished with** (any lead whose
  `previous_lead_id` is this one): handed off before, or the person came back in the same
  funnel. That is also what makes a second run a no-op.
- **A stuck playbook's hand-off**: leads the detector left at `handoff_scheduled` whose date
  has passed, to the funnel the stage's playbook names today.
- **The stuck lead is not closed.** §5.7 says "move to", and Lost means a person decided
  (§7). The source keeps its stage and status, gets `stuck_action_taken: handed_off`,
  `dial_paused` and its queued calls cancelled, so the person is called from one funnel
  only. *Reading, owed the owner: whether the source should close, and as what.*
- A refusal (`dnc`, `lead_exists`, `no_room`, `target_gone`, `changed`, `already`) writes
  nothing and is counted in the tick; the lead is looked at again the next day.
- **Not run**: a stage's `call_behaviour: handoff`. It has no target of its own and belongs
  to the rules engine (CRM §14.2). The builder says so where it is chosen.

Exit check: `test/d30-lead-rules.e2e.test.ts` (13), `shared/schemas/src/lead-rules.test.ts` (12).

### 16. The post-call job and a stage that hands off (8 Dec)

CRM §9 and §14.4 ask for a job that reads each finished call and moves the lead; CRM §5.4
lets a stage hand its leads to another funnel. Both are built. What was decided on the way:

**The job.** `lead-postcall` runs on its own queue, `leads` (the sixth; concurrency 2), for
the reason `prompting` is separate: a job on it is a model round trip and must not delay a
`calls` write-behind. It is queued by `call_analyzed` (job id `lpc-<call_id>`, two attempts
ten seconds apart). `LeadPostcallService.process()`:

1. Skips a test call, a browser call, a declined call, a purged call, a call already
   processed, a workspace with Leads off, and a paused workspace.
2. Finds the lead: the call's own `lead_id`; else the other party's live lead (open before
   parked, most recently touched); else, for an inbound caller who spoke, a new lead in the
   active funnel that has "create leads from inbound calls" on (the default first), at its
   entry stage, under the `leads:<ws>` lock and the plan's stored-lead limit.
3. No caller turn in the transcript, or a lead that is closed: a `call` activity and nothing
   else. It is not a touch and the model is not asked.
4. Otherwise the model reads the transcript (`PromptProvider.readCall`, 20 s, no database
   connection held), `judgeDecision()` (§13) judges the reading and `heldDecision()` applies
   the switch below.
5. One transaction writes everything: the claim on `calls.lead_processed_at`, the lead row
   locked and re-read, card fields, touches, the move or the review item, the timeline.

Exactly-once is the claim in step 5: a replayed `call_analyzed` finds the column set. A
person's move made while the model was reading wins: the call is recorded with
`lead_changed` and moves nothing.

**The switch: `leads_auto_apply`, off.** The CRM §16 bar (85 % agreement on 20 labelled
transcripts) has not been measured, and the run costs money. Until it has, a decision the
code would apply becomes a review item (`held_by: auto_apply_off`) and the lead is marked
`needs_review`. One thing is never held: a do-not-call request (CRM §15, "within the same
post-call job") closes the lead as Lost `dnc`, writes the `dnc_entries` row and the
withdrawn consent record, and cancels the person's queued calls. A wrongly applied
do-not-call costs one lead; a missed one is a call to a person who asked for none.

**Card fields.** `mergeCallFields()`: a value typed by a person counts as certain; a value
from an earlier call is replaced only by one at least as sure; a confirmed value is never
replaced by an unconfirmed one. What was kept is named on the `call` activity.

**When the model cannot be asked** (paused generation, no key, a provider error): the first
attempt throws for the queue; the last writes "processing failed" on the card, marks the
lead for review and does not claim the call, so replaying its `call_analyzed` from the
console reads it again.

**Retention.** The §17 purge clears, in the transaction that clears the call, what the call
left in Leads: the evidence and reason on its `stage_history` rows, the payload of its
`lead_activities`, and its review item's suggestion. The rows stay; the append-only trigger
already allows exactly these clears to the admin role.

**A stage that hands off.** The spec names the behaviour and no target, so the stage gained
`handoff_funnel_id`: another active funnel of the same workspace, required with the
behaviour, cleared without it, and counted as a hand-off rule by the plan check. A lead is
handed off when it enters the stage (after a manual move, after a post-call move) and by
the daily `handoffs` sweep for leads already there. It is the same `handOff` the funnel
rules use (§15): one linked lead, never for a do-not-call person, never twice. The source
lead stays open at the stage with calls paused.

**A manual move closes open review items** for the lead (`overridden`) and clears
`needs_review`. There are no review routes yet, so this is the only way a suggestion is
resolved today.

**Departures from the spec, owed the owner's sign-off:**

- CRM §14.6 creates the inbound lead "at the stage matching the receptionist outcome". The
  lead enters at the funnel's entry stage and the same judged reading runs, so the stage is
  decided by one piece of code, not two.
- An inbound caller's lead carries `consent_source: none`. Whether a call to the business is
  consent to be called back is counsel's question (§5 #10); `decideOutbound()` will refuse
  such a lead until someone records consent.
- CRM §5.5's manual hold lasts "until the next touch": a conversation on a call is read as
  that touch and ends the hold.
- A model's "stuck" decision flags nothing. The hourly detector (§12) decides from counts,
  and its blocker is never a guess.
- CRM §14.4's fallback to `call_ended` after 60 s without analysis is not built: a call
  whose analysis never arrives is not read (the `call-recovery` schedule usually supplies
  the missing `call_analyzed`).

**Not built**: the review routes and Undo, the stage-entry and review notifications, a task
on entry for manual and time-rule moves, the COGS line for the read, "Publish agent" from
the builder (blocked on §14's open question about which column links a funnel and an
agent), and the builder's picker for the hand-off target.

Exit check: `backend/api/test/d31-lead-postcall.e2e.test.ts` (22),
`backend/api/src/modules/leads/postcall.rules.test.ts` (15). Migration
`20261208100000_lead_postcall`.

### 17. Calling consent recorded and removed on a lead that exists (17 Dec)

Until now consent could only be given with `POST /leads`. A lead that arrives without it (a
HubSpot import, an inbound caller) had no way to gain it, so it could never become dialable.
Decided by Saksham on 17 Dec; nothing here was in the CRM spec's route list.

- **`POST /leads/:id/consent`** (owner, admin, editor): `source` (the five ways, never `none`),
  `given_by` (who agreed), `given_at` (not later than now; five minutes of clock slack) and
  `evidence` (what they agreed to and where), all required. One transaction: a `granted`
  `consent_records` row (`given_by` is a new column; the member is `attested_by_user_id`), the
  lead's `consent_source` / `consent_at`, a `consent` timeline row and `lead.consent_recorded`
  in `audit_log`. The audit row holds the source and the date, never the evidence or the name:
  those stay on the append-only record. Recording again adds a row; the lead shows the newest.
- **`POST /leads/:id/consent/withdraw`** ("Remove consent"): a `withdrawn` row beside the grants,
  the lead back to `none`, its `queued` `call_queue` rows cancelled, `lead.consent_withdrawn`.
  A lead with no consent is answered as it is and nothing is written. Nothing is ever deleted:
  `consent_records` refuses UPDATE and DELETE for every role, as before.
- **Consent is the lead's alone.** The same person's lead in another funnel stays `none`. The
  two existing carriers are unchanged and are the spec's: a hand-off copies it to the new lead
  (CRM §5.5) and a merge moves it between two leads of one contact.
- **A number on `dnc_entries` is refused** (`409 DNC_LISTED`): someone who asked not to be
  called is taken off that list first, on purpose.
- **Recording consent rings nobody.** It writes no `call_queue` row, changes no next action and
  touches no outbound code; there is still no dialer and no lead source in `decideOutbound()`.
  The e2e file asserts the absence (`call_queue`, `dial_attempts`, `outbound_calls`, `calls`,
  call ledger rows). When the dialer is built it reads `consent_source` through that one gate.
- **Consent held in HubSpot is not consent here.** The import still writes `none` and no
  consent record, and a repeat import never touches consent (ADR 0055; counsel's answer on
  sign-off row 12 is still owed).
- `GET /leads/:id` answers `consent`: the newest grant (who, when, how, evidence, who recorded
  it and when), null while the lead has none. A lead that took its consent from a hand-off or
  a merge has no record of its own and reads from its own columns.
- The portal: "Record consent" / "View consent" on each row of the leads list (editor and up),
  one dialog (`LeadConsentDialog`), the form's rules in the pure `consentProblems()`.
- Deploy: the migration is additive (`consent_records.given_by`, the wider
  `lead_activities_type_check`). `consent` is a new `leadActivityType`; no deployed portal
  reads a lead's timeline yet, so the order does not matter for this one.

Not built: consent on several leads at once, a consent filter in the list's UI (the API has
`?consent=`), the console's view of the history.

Exit check: `test/d38-lead-consent.e2e.test.ts` (17).

### 18. Consent heard on a call: the model suggests, a person confirms (17 Dec)

A caller who tells the agent "yes, call me back" has agreed, and until now a team member had to
notice that and type it into §17's form. Decided by Saksham on 17 Dec; counsel has not yet said
what counts as valid consent, so nothing here grants anything on its own.

- **The read that already happens finds it.** `lead-postcall`'s one model read answers one more
  part, `consent: {agent_question, caller_reply}`. No second model call, no extra cost per call.
  The model is told that only plain agreement to be phoned in future counts and that giving a
  number is not agreeing.
- **Code decides whether that is evidence**: the pure `consentEvidence()` in
  `shared/schemas/src/lead-decision.ts`. The reply must be the caller's own turn in a transcript
  with speaker labels, never right after a negation; a quoted question must be the agent's turn
  directly before it and be a question; without a question the reply must be at least four words
  and not a bare "yes". A do-not-call request on the same call means no evidence. What is kept
  is the transcript's own whole turns, never the model's wording.
- **A suggestion is a `consent_suggestions` row**, written in the post-call transaction: the
  lead, the call, the call's end time, the caller's number, the agent's question, the caller's
  words, `pending`, and an expiry `CONSENT_SUGGESTION_DAYS` (30) ahead. One per call, one
  `pending` per lead (a newer call's replaces the older as `superseded`). None is written when
  the lead already holds consent, the number is on `dnc_entries`, the lead is closing as lost,
  or a withdrawal is on record since the call ended. Behind its own flag,
  `leads_consent_suggestions` (off, rollout 0), separate from `leads_auto_apply`.
- **Only a person grants.** `POST /leads/:id/consent-suggestions/:suggestionId/confirm` and
  `/reject {reason?}` (owner, admin, editor). Confirm, under the lead's row lock: refused for a
  do-not-call number (`409 DNC_LISTED`) and for a suggestion that is settled, expired or older
  than a withdrawal (`409 CONSENT_SUGGESTION_SETTLED`); then a `granted` `consent_records` row
  with `source = call`, `captured_at` = the call's end, the call id, the member as
  `attested_by_user_id` and **the words copied into `evidence_text`**, so the record outlives the
  transcript. The lead reads `consent_source = call`. Reject writes no consent record. Both
  write a timeline row and `audit_log` (`lead.consent_confirmed`,
  `lead.consent_suggestion_rejected`), without the words. `call` cannot be chosen in the manual
  form or on `POST /leads` (`typedConsentSource`).
- **The database holds the rules the service could forget.** A `granted` record with
  `source = call` needs `attested_by_user_id` (check constraint), so no job can write one. The
  customer role cannot insert a suggestion and can update only its settlement columns. A settled
  suggestion never changes status again (trigger). A `withdrawn` consent record cancels the
  lead's pending suggestion; so does deleting or merging the lead.
- **A do-not-call entry now removes consent** (new, and wider than suggestions): the trigger
  `dnc_entries_withdraw_consent` runs on every insert into `dnc_entries`, whoever wrote it. For
  each lead of that number it cancels pending suggestions and, where the lead held consent,
  writes a `withdrawn` record, sets the lead to `none` and adds a timeline row. Before this a
  lead marked do-not-call kept its consent on record. Taking the number off the list restores
  nothing.
- **Nothing here dials.** No `call_queue`, `dial_attempts`, `outbound_calls` or `calls` row is
  written by a suggestion, a confirm or a reject; the e2e file asserts the absence.
- **Retention**: the hourly purge expires the call's pending suggestion and blanks the question
  and the words on every suggestion of that call. A confirmed consent record keeps its copy:
  that is the point of copying it.
- `GET /leads/:id` answers `consent_suggestion` (pending and unexpired, the number masked for a
  viewer); list rows answer `consent_suggested`. The portal: "Heard on a call" under the
  consent column and "Review consent" on the row, which opens the dialog on the call's time,
  number, question and reply with "Confirm consent", "Not consent" and "Record by hand".
- Deploy: additive migration (`consent_suggestions`, `'call'` in the lead's consent sources, the
  check, four triggers, the flag row). `call` is a new `consentSource`: **portal and console
  before the API**, as with any new enum value.

Not measured: how often the real model finds consent that is there, or suggests it where it is
not. The scripted provider and the pure rules are tested; an accuracy run on labelled
transcripts costs money and has not been run. The negation guard knows English only. Keep the
flag off for customers until that run and counsel's answer.

Not built: a list filter for leads with a suggestion, a notification when one arrives, the
console's view, expiring rows by a sweep (an expired row is simply never shown or confirmable).

Exit check: `test/d39-consent-suggestions.e2e.test.ts` (20), `consentEvidence` in
`shared/schemas/src/lead-decision.test.ts` (8).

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

**Addendum, 25 Dec (code review of the leads routes).**

- **One order for a grant and a listing.** `recordConsent` read the do-not-call list and then
  wrote the grant with no lock, and the `dnc_entries` trigger read each lead's consent from its
  own snapshot, so the two could pass each other and leave consent on a listed number. Every
  consent write now starts with `LeadsService.loadLocked` (the lead row `FOR UPDATE`, then the
  read), and the trigger locks the lead rows of the number as it reads them (migration
  `20261225090000_dnc_consent_lock`). Whichever comes second sees the first: the grant is
  refused `DNC_LISTED`, or the listing withdraws it.
- **The flag off hides a waiting suggestion.** `leads_consent_suggestions` was read only by the
  after-call job, so a suggestion already waiting could still be confirmed after the flag was
  switched off. With the flag off for the workspace, `GET /leads/:id` answers
  `consent_suggestion: null` and confirm and reject answer `404`. The row is kept and is back
  if the flag returns before it expires.
- **The consent shown on a card** takes its evidence from the lead's newest consent record
  only when that record is a grant. A grant taken back and followed by consent that arrived by
  a merge used to show the withdrawn grant's evidence.

# Automated Retell workspace provisioning: research

Date: 23 Dec 2026. Investigation only: no Retell API call was made, no account, workspace or key
was created, and no existing file was changed. Every Retell claim below cites a page or SDK file that
was opened and read on this date. A claim that rests only on a search snippet or a community post is
labelled as such.

**Answer: NO. Retell offers no authorised way to provision a workspace per customer.** Its own documentation says:
"Retell does not expose an API to programmatically create, delete, or switch workspaces, so
per-tenant workspace provisioning has to be done by hand in the dashboard." API keys are made in the
dashboard too. Retell's documented advice for a SaaS platform is the design we already run: one
workspace, with tenants modelled in our own database.

---

## 1. Executive summary

| Question | Finding | Status |
| --- | --- | --- |
| Can our backend create a Retell workspace? | No. Dashboard only, stated explicitly by Retell. | Verified |
| Can it create an API key for a workspace? | No. Keys are created, scoped, IP-restricted, rotated and deleted in the dashboard. The only key endpoint is a read (`GET /get-api-key-info`). | Verified |
| Can it create a Retell account or organisation? | No public endpoint, and no SDK method. | Verified (absence across docs, both SDKs, MCP server) |
| Is there a partner or enterprise provisioning API? | Nothing public describes one. The partner page mentions "advanced APIs" for partners and an "embed" track with no detail. | **Unverified**: only Retell can answer |
| Is a per-customer workspace worth it even if done by hand? | Each workspace has its own payment method, credit balance and invoices. Per-tenant workspaces would mean a card and a Retell balance per customer, which breaks our prepaid-credit model, or a manual card setup per customer. | Verified (Retell docs) |
| What does Retell recommend for a SaaS? | "keep all Retell resources in a single workspace and model your tenants in your own application database." | Verified |

**Recommendation:** stay on one Retell workspace per environment (Approach C, ADR 0003 §5), and fix
the one real gap found: dev, staging and prod currently share **one** Retell workspace and key. Prod
should get its own workspace, with its own key, now. Ask Retell in writing whether a partner
provisioning API exists. Do not plan around one until they answer yes.

---

## 2. Existing integration architecture (Phase 1)

### 2.1 Authentication and the key

| What | Where | Evidence |
| --- | --- | --- |
| The key is read once at boot from `RETELL_API_KEY` | [retell.config.ts:36-45](../../backend/api/src/modules/retell/retell.config.ts#L36-L45) | `this.apiKey = env.RETELL_API_KEY?.trim() ?? ''` |
| One SDK client per process, one key | [retell.gateway.ts:48-55](../../backend/api/src/modules/retell/retell.gateway.ts#L48-L55) | `this.sdk ??= new Retell({ apiKey: this.config.apiKey, … })` |
| The same key verifies webhooks | [retell.gateway.ts:539-560](../../backend/api/src/modules/retell/retell.gateway.ts#L539-L560) | `Retell.verify(body, this.config.apiKey, signature)`. Retell signs with the key that carries the "webhook" badge (ADR 0003 §A) |
| The same key authenticates the live-transcript monitor socket | [retell.gateway.ts:236-238](../../backend/api/src/modules/retell/retell.gateway.ts#L236-L238) | `['bearer', this.config.apiKey]` |
| Storage | AWS SSM Parameter Store per environment; required by [ssm-put-env.sh:25](../../infra/scripts/ssm-put-env.sh#L25) and [deploy.sh:54](../../infra/scripts/deploy.sh#L54); local in `.env` ([.env.example:92-94](../../.env.example#L92-L94)) | Never in the repo, never sent to a browser |
| Other env vars | `RETELL_TIMEOUT_MS` (20 s), `RETELL_MAX_RETRIES` (3), `API_PUBLIC_URL` (callback base, baked into every agent and number) | retell.config.ts |

### 2.2 SDK and API versions

- Server: `retell-sdk` **6.2.27** (released 6 Dec 2026), pinned in `backend/api/package.json`. The
  newest is 6.2.31 (21 Dec 2026). Its only new resources are `campaign` and `campaign-contact`.
- Browser: `retell-client-js-sdk` ^3.0.1, used only for WebRTC on test calls. The token is minted by our API.
- Only [retell.gateway.ts](../../backend/api/src/modules/retell/retell.gateway.ts) and
  [retell.types.ts](../../backend/api/src/modules/retell/retell.types.ts) import the SDK in
  production code (tests import it for fixtures). This is the `RetellGateway` isolation invariant.
- Endpoints in use: `create/update/delete-retell-llm`, `create/update/get/delete-agent`,
  `create-agent-version`, `publish-agent-version`, `list-agent-versions`, `list-voices`,
  `add-community-voice`, `create/import/update/get/delete-phone-number`, `v2/list-phone-numbers`,
  knowledge-base create/add-sources/delete-source/list/get/delete, `v3/create-web-call`,
  `v2/create-phone-call`, `v2/get-call`, `v3/list-calls`, `v2/delete-call`, `get-concurrency`,
  and the `v2/monitor-call` WebSocket.

### 2.3 How Retell objects map to our tenants

| Retell object | Our record | Tenant link |
| --- | --- | --- |
| Retell LLM + agent (one each per agent) | `agents.retell_llm_id`, `agents.retell_agent_id` ([schema.prisma:683-684](../../backend/db/prisma/schema.prisma#L683-L684)) | `agents.tenant_id`, RLS |
| Agent version | `agent_versions.retell_agent_version` ([schema.prisma:745](../../backend/db/prisma/schema.prisma#L745)) | through the agent |
| Knowledge base (one per agent) | `agents.retell_kb_id` ([schema.prisma:685](../../backend/db/prisma/schema.prisma#L685)), sources in `knowledge_sources.retell_source_id` ([:801](../../backend/db/prisma/schema.prisma#L801)) | named `kb-<agent id>` on the platform |
| Phone number | `phone_numbers` (`e164`, `retell_meta_json` [:921](../../backend/db/prisma/schema.prisma#L921), unguessable `number_token`) | nicknamed `num-<row id>` ([number-provisioning.service.ts:19](../../backend/api/src/modules/numbers/number-provisioning.service.ts#L19)); inbound webhook URL carries the token ([retell.config.ts:90](../../backend/api/src/modules/retell/retell.config.ts#L90)) |
| Call | `calls` row, `retell_cost_cents` ([:975](../../backend/db/prisma/schema.prisma#L975)) | `metadata.tenant_id` on every call we authorise or mint, else the agent, else the number dialled ([calls.service.ts:652-680](../../backend/api/src/modules/calls/calls.service.ts#L652-L680), ADR 0011 §2) |
| Voices | `voices.retell_voice_id` (global catalogue) | not per tenant; curated voices are imported per **platform** workspace and get a different id in each ([curated-voices.ts:9](../../backend/api/src/modules/voices/curated-voices.ts#L9)) |

Usage and billing: our own prepaid ledger is billed from `call_ended` (`credit_ledger`, the `wallet`
module). Retell's cost per call is kept as COGS from `call_analyzed`. A nightly reconciliation
compares our `calls` with `v3/list-calls`. The customer never sees Retell; `/admin/*` and the portal
are the only surfaces.

### 2.4 What the spec and ADRs already say

- Portal spec, "Items to verify against Retell during P0" ([voice-agent-portal-spec.md:1238](../voice-agent-portal-spec.md)): "Retell
  'workspaces'/sub-accounts — if available, evaluate one workspace per tenant for isolation".
- Portal spec, security section ([line 1177](../voice-agent-portal-spec.md)): "all Retell object ids mapped to tenants".
- ADR 0003 §5 ([0003-retell-findings.md:114-123](../decisions/0003-retell-findings.md)) answered §21
  on 15 Sep 2026: workspaces are dashboard-only. **Decision: one Retell workspace per environment,
  never per tenant.** This research confirms that finding against today's docs and SDK.
- The agency / white-label tier and "public API + API keys" are P3 in the spec's phase table (line 1210), not current scope.

### 2.5 A gap the investigation found

ADR 0003, CLAUDE.md and [provisioning.md:14](../runbooks/provisioning.md) all say "one workspace per
environment". **That is not true today.** On 23 Dec 2026, hashes of `RETELL_API_KEY` in the local
`.env` and in SSM for staging and prod were identical. The values were never printed. So one Retell
workspace serves dev, staging and prod. Consequences: a dev script that lists, deletes or buys acts
on prod's objects. Test-number rentals land on prod's invoice. Prod's 20-call concurrency pool is
shared with every test call. One leaked dev key is a prod key. This gap is independent of the
question asked, and it is the most urgent finding.

---

## 3. Official Retell API capabilities (Phase 2)

| Capability | Classification | Source | Evidence (verbatim) | Status |
| --- | --- | --- | --- | --- |
| Create / delete / switch workspace | **Dashboard only** | https://docs.retellai.com/accounts/workspace.md | "Retell does not expose an API to programmatically create, delete, or switch workspaces, so per-tenant workspace provisioning has to be done by hand in the dashboard." | Verified |
| Same, for agencies | Dashboard only | https://www.retellai.com/use-cases/white-label-ai-voice-agents | "Workspaces are created in the dashboard, not through the API, so plan a few minutes of setup per new client." | Verified |
| Create API key | **Dashboard only** | https://docs.retellai.com/accounts/manage-api-keys.md | "Create a new API key — Click the "Add" button" | Verified |
| Scope a key (No Access / Read / Edit per group: Agent, Testing, History, Export, Call, Phone) | Dashboard only | same page | "enable **Restrict permissions** when you create or edit the key, then choose an access level for each permission group" | Verified |
| Restrict a key to IP addresses / CIDR | Dashboard only | same page | "Enable "Restrict IP addresses" when creating or editing a key" | Verified |
| Rotate / delete a key | Dashboard only | same page; changelog 18 Nov 2024 (https://www.retellai.com/changelog) | "If a key is compromised, delete it immediately and create a new one." | Verified |
| Webhook signing key | Dashboard setting | https://docs.retellai.com/accounts/api-keys-overview.md; manage-api-keys.md | The webhook key "Is used to sign and verify webhook requests" and "Cannot be deleted"; "Only one key can be set as the webhook key at a time" | Verified |
| Read which key/org is calling | **Official, undocumented** (read only) | SDK `resources/identity.d.ts`; `GET /get-api-key-info` | "Get info about the API key used to authenticate, and the org that owns it." Returns `api_key_name`, `org_id`, `org_name` | Verified in SDK; not in the docs index |
| Members, invitations, roles (Admin / Developer / Member) | Dashboard only | workspace.md; changelog 22 Sep 2025 | "Assign roles today in the User Manager." No endpoint | Verified |
| Key isolation | Documented behaviour | workspace.md | "A key from one workspace cannot access another workspace's data." | Verified |
| Billing per workspace | Documented behaviour | workspace.md | "each workspace has its own payment method, credit balance, and invoices … Adding a card in one workspace does not carry over to another." | Verified |
| Concurrency per workspace | Documented | https://docs.retellai.com/deploy/concurrency.md | "Concurrency limits apply per workspace, not per account." "Pay-As-You-Go workspaces are allocated a quota of **20 concurrent calls** by default." | Verified |
| Multi-tenant SaaS guidance | Documented | workspace.md | "keep all Retell resources in a single workspace and model your tenants in your own application database." "Use metadata and dynamic variables on each call to attribute usage back to your tenant." | Verified |
| Agency guidance | Documented (manual) | workspace.md | "create one workspace per client so each client's agents, numbers, keys, and invoices stay separate." | Verified |
| Workspaces per user | Third party, unofficial | https://community.retellai.com/t/unable-to-create-new-workspace-user-has-reached-the-limit-of-allowed-organizations/3384 | Error "User has reached the limit of allowed organizations"; a forum reply (no staff badge seen) says 50 by default, raised by support | Uncertain |
| Account / organisation creation | Not found | API reference index (https://docs.retellai.com/llms.txt, 129 pages), both SDKs, MCP server | No endpoint | Verified absence |
| Partner provisioning, sub-accounts | Not found publicly | https://www.retellai.com/partners-program | "You pay for platform usage the same way any Retell customer does." "If you embed or extend Retell inside your own product, apply here and we'll route you to the right partnership track." | **Unverified**: undisclosed track |

API reference groups (llms.txt): Call, Chat, Agent Playground Completion, Phone Number, Voice Agent
(incl. versions, publish, tags), Chat Agent, Retell LLM, Conversation Flow, Get MCP Tools, Knowledge
Base, Voice, Batch Call, Campaign, Contact, App, CRM, Tests, Get Concurrency, List Export Requests,
LLM WebSocket. None manages workspaces, organisations, members or keys.

---

## 4. SDK and source-code findings

Every HTTP path in the installed `retell-sdk@6.2.27` was extracted from `resources/*.js`
(`node_modules/.pnpm/retell-sdk@6.2.27/node_modules/retell-sdk/`). Six of them are the per-call and
version routes that the web research also found missing from the docs. The tenancy-relevant results:

- No path contains `workspace`, `org`, `account`, `member`, `invite` or a key operation, apart from
  `GET /get-api-key-info` (resource `identity`, read only).
- `retell-sdk@6.2.31` (packed into a scratch folder and read, not installed) has 130 paths. It adds
  `campaign` and `campaign-contact`, and still has nothing for workspaces or keys.
- The client takes exactly one `apiKey` and one `baseURL` (`client.js:62-92`). There is no
  workspace or org header, so the key alone decides the workspace.
- The SDK's `.stats.yml` reports "configured_endpoints: 131", in line with the count above.
- **Official MCP server** (https://docs.retellai.com/get-started/mcp-server.md): hosted at
  `mcp.retellai.com`, authenticated with a workspace API key, three generic tools
  (`list_api_endpoints`, `get_api_endpoint_schema`, `invoke_api_endpoint`). It can reach only the
  public API, so it cannot create a workspace or a key either.
- **CLI**: no official one. `retell-cli` on npm (v2.2.0) describes itself as a "Community CLI". The
  RetellAI GitHub organisation's 11 repositories are SDKs, demos and tools; none provisions anything.
- **OpenAPI**: no standalone spec file (`docs.retellai.com/openapi.json` is 404). Per-endpoint
  OpenAPI blocks are embedded in reference pages (seen in search snippets only).

---

## 5. Workspace creation feasibility

Not possible through any authorised method. Evidence: the explicit statement on the workspace page,
the white-label page's "not through the API", and the absence of any such path in both SDKs, the
API reference index and the MCP server. Classification: **dashboard only**.

## 6. API key generation feasibility

A separate blocker, and just as firm. Keys are created, scoped, IP-restricted, set as the webhook
key, rotated and deleted only in the dashboard. Even a hypothetical workspace API would still leave
a human pasting the new key into our system. Can the master account read a customer workspace's
keys? Not through any API: keys are per workspace, and "a key from one workspace cannot access
another workspace's data". The docs do not say whether a key is shown only once at creation.
**Unverified**; it does not change the conclusion.

## 7. Organisation and account provisioning

Retell's internals call a workspace an "org" (`org_id` in `get-api-key-info`, the "limit of allowed
organizations" error, the Oct 2024 changelog: "create different organizations for your clients").
There is no API to create an org or a Retell user account. Sign-up and workspace creation are
interactive dashboard flows, each workspace needing its own payment method.

---

## 8. Comparison of the four approaches

| | A. Org-level provisioning | B. Account provisioning | C. One workspace, per-tenant resources | D. Dashboard automation |
| --- | --- | --- | --- | --- |
| Create workspace | Not supported | Not supported | Not needed | Technically scriptable, not authorised |
| Create key | Not supported | Not supported | One key per environment, made by hand once | Would scrape a secret from a UI |
| Billing | Each workspace pays Retell itself | Same, per account | One Retell invoice; we bill tenants from our ledger | Same as A, plus a card per workspace by hand |
| Isolation | Full (keys, data, concurrency, KB quota) | Full | Logical: our RLS, id mapping, signed tokens | Full, if it worked |
| Human per sign-up | Yes (today) | Yes | **No** | Not in principle; fragile in practice |
| Retell's guidance | For agencies, manual | n/a | **Recommended for SaaS** | n/a |
| Partner / enterprise | Unknown; ask | Unknown; ask | Not needed | n/a |
| Verdict | Blocked | Blocked | **Use (already built)** | **Reject** |

### Approach A: organisation-level provisioning

No org-level key or endpoint exists publicly. A partner programme exists, but its public page offers
badges, co-marketing, early access and support, and says partners "pay for platform usage the same
way any Retell customer does". It describes no sub-accounts and no provisioning API. **Requires
Retell to confirm**; treat it as unavailable.

### Approach B: account provisioning

No API creates a Retell account. Sign-up is an interactive flow with email verification, and each
workspace then needs a payment method. Blocked.

### Approach C: one workspace with resource isolation

This is what runs today, and Retell recommends it for SaaS. What the platform gives us, and what is ours:

- **Ours, and enforced:** every Retell id is stored on a tenant-scoped row under Postgres RLS
  (`assertRlsEnforced()` refuses to boot otherwise). A customer can only name our ids, never a Retell
  id. Every call is attributed by `metadata.tenant_id`, with the agent and then the number as
  fallbacks. Inbound authorisation is per number through an unguessable `number_token`. Platform
  objects are named after our row ids (`num-<id>`, `kb-<agent id>`), so retries look before they
  buy. Webhooks are verified on the raw body and deduped. The key never leaves the backend.
- **Shared, by construction:** one concurrency pool (20 by default, up to 200 purchasable, ADR 0003
  §10), so our per-plan caps must sum below it (monitored against `concurrency_limit`). The "first
  10 knowledge bases free" allowance is shared. One invoice, attributed to tenants by our own
  `retell_cost_cents` and the nightly reconciliation. One key, so one leak exposes every tenant's
  Retell objects. A bug in our id mapping could cross tenants; RLS and the gateway being the only
  SDK user are the guard.
- **Resource separation is not workspace isolation.** A Retell-side incident or a key compromise
  affects all tenants of the environment at once. Separate workspaces would contain both per tenant.

### Approach D: browser automation of the dashboard

Assessed, not built. It would mean a headless browser signed in as a Retell user, creating
workspaces, adding a card to each and copying a key out of the UI. Rejected:

- It drives Retell's private dashboard backend, which the restrictions of this investigation forbid
  and which Retell has not authorised. It is likely to breach their terms of service.
- MFA, CAPTCHA or bot detection on the dashboard would have to be defeated, which is out of bounds.
- A long-lived logged-in human session becomes a production credential with access to every workspace.
- Any UI change breaks onboarding silently. There is no idempotency, and partial failures leave
  orphan workspaces we cannot list or delete over an API.
- It still leaves a payment method per workspace, and a 50-workspace-per-user default (unofficial).

---

## 9. Security and multi-tenant implications

**If per-tenant workspaces ever became available**, these parts of our backend would have to change.
Each is a large, cross-cutting change, not a configuration switch:

- `RetellGateway` would become a client per workspace: a key looked up per call, sealed at rest
  with the existing envelope encryption (`modules/crypto`, like SIP credentials and calendar tokens),
  never in a job payload or a log.
- **Webhook verification would need the tenant before the signature.** Each workspace signs with
  its own webhook key, so `/webhooks/retell` and `/webhooks/retell/tools/*` would need a
  per-workspace token in the URL to choose the key to verify with. Today one key verifies everything.
- The §13.9 inbound path (Redis-only, p95 < 300 ms) would need the key choice in `num:{e164}`.
- The live-transcript relay, call recovery, reconciliation, retention purge (`delete-call`), the
  concurrency monitor and the number purchase walk all iterate one workspace today. Each would loop
  over N workspaces with their own rate limits and failures.
- The `voices` catalogue is global and keyed by Retell voice id. Curated voices get a different id
  per workspace, so voices would become per workspace: a schema change, and `voices:import` per tenant.
- Provisioning would need its own step machine (like activation, ADR 0013): look up by name before
  creating, since Retell has no idempotency keys. Store the platform's answer before the next call.
  Prevent duplicates on a retried registration. Roll back by deleting objects, but a workspace
  cannot be deleted over an API.
- Each workspace's own Retell balance and card would need funding and monitoring, or customers would
  pay Retell directly. That exposes Retell, against the invariant that Retell is never named to a customer.

**For the current design (C)**, the controls worth adding now are all one-time manual dashboard work:

1. A separate Retell workspace for prod with its own key (section 2.5). This is the agency model
   applied to our three environments, which is what ADR 0003 intended.
2. On the prod key: **IP restriction** to the EC2 instance's Elastic IP, so a leaked key is useless
   elsewhere. Possibly **permission scoping** too (it needs Agent, Testing, History, Call and Phone
   Edit; Export can be No Access). *Unverified:* whether a restricted key can also be the webhook key,
   since our code uses one key for both. Check in the dashboard before restricting.
3. A rotation runbook: new key in the dashboard → `ssm-put-env.sh` → deploy → delete the old key.
   Note the webhook key "Cannot be deleted" while it holds the badge, so move the badge first.

---

## 10. Technical blockers

1. No API to create a workspace (verified).
2. No API to create, scope or rotate an API key (verified).
3. Billing is per workspace with a card each, which is incompatible with automated sign-up and with
   our prepaid model (verified).
4. A default cap on workspaces per user (unofficial, forum).
5. Our backend assumes one key per process (section 9). Removable, but several weeks of work.

## 11. Dependencies on Retell support

Questions to send to Retell partnerships (https://www.retellai.com/partners-program, "embed or
extend Retell inside your own product"):

1. Is there a partner or enterprise API to create workspaces and issue their API keys?
2. Can one billing account (ours) pay for many workspaces, with consolidated invoicing?
3. Can a key be created with scopes and IP restriction over an API, and is it shown only once?
4. What is the workspace limit per user or org, and can it be raised?
5. Can a scoped, IP-restricted key also be the webhook signing key?
6. Is the concurrency pool purchasable per workspace through an API?

## 12. Recommended architecture

Keep Approach C (ADR 0003 §5), the design Retell itself recommends for SaaS, and close the gap:

1. Create a prod-only Retell workspace by hand, with a prod key held only in SSM `/voice-agent/prod/`.
   Then move prod's agents with a republish, import the curated voices with `voices:import`, and
   buy or re-import numbers there. Prod's numbers were already removed on 23 Dec, so there are no
   live numbers to migrate. Keep dev and staging on another workspace, or one each.
2. IP-restrict (and, if compatible with the webhook badge, scope) the prod key.
3. Correct CLAUDE.md, ADR 0003 and `provisioning.md` once prod is separate.
4. If Retell answers "yes" to a partner provisioning API: write an ADR. Design per-tenant
   workspaces as an **opt-in tier** (for example Volume or a future agency plan) rather than for
   every sign-up, because of the per-workspace billing.

## 13. Estimated implementation effort

| Work | Effort | Notes |
| --- | --- | --- |
| Separate prod workspace, key, voices, republish, docs | 2 to 3 days | Mostly ops; one person |
| IP restriction + rotation runbook | Half a day | Dashboard plus SSM |
| Per-tenant workspaces with manual creation (staff pastes a key in the console) | 4 to 6 weeks | Gateway per tenant, webhook routing, voices per workspace, every schedule per workspace, console screens, tests. Still a human per sign-up |
| Fully automated per-tenant workspaces | Not estimable | Blocked on Retell (section 11) |
| Browser automation | Not to be built | Section 8, D |

## 14. Go / no-go

- **No-go** on automatic per-customer Retell workspaces: no authorised method exists.
- **No-go** on dashboard automation.
- **Go** on staying with one workspace per environment, and on separating prod's workspace and key now.
- **Go** on one written question to Retell partnerships (section 11).

---

## Phase 6: simulated onboarding flow

No real request was made. Each step is marked with what supports it today.

| Step | Mechanism | Status |
| --- | --- | --- |
| Customer registration | Auth0 sign-up → `POST /webhooks/auth` → `users` row; `POST /workspaces` creates the tenant | Supported (ours) |
| Provisioning request | Would be a `jobs` row step machine, like activation | Supported (ours, pattern exists) |
| Workspace creation | No endpoint; "has to be done by hand in the dashboard" | **Not currently supported** (manual only) |
| Payment method for the workspace | Dashboard, per workspace | **Requires manual action** |
| API key generation | Dashboard "Add" | **Not currently supported** (manual only) |
| Key scoping / IP restriction | Dashboard | Requires manual action |
| Secure credential storage | `modules/crypto` envelope encryption, SSM | Supported (ours) |
| Agent, LLM, KB, number provisioning | `create-retell-llm`, `create-agent`, `create-knowledge-base`, `create-phone-number` / `import-phone-number` | Supported by official API, inside a workspace whose key we hold |
| Customer ready | Activation `publish → provision → bind → mark_live` | Supported, today, in the shared workspace |
| Any of the above through a partner API | Undisclosed | **Not yet verified** |

## Final answer

**Can we automatically create a completely separate Retell workspace, generate its API key, and
provision its resources whenever a new customer registers, without any human intervention?**

**NO: not supported through authorised provisioning methods.**

Retell states it directly: "Retell does not expose an API to programmatically create, delete, or
switch workspaces, so per-tenant workspace provisioning has to be done by hand in the dashboard"
(docs.retellai.com/accounts/workspace.md). API keys are also created only in the dashboard
(accounts/manage-api-keys.md). Neither SDK (6.2.27 in use, 6.2.31 latest), the 129-page API
reference, nor the official MCP server has a workspace, organisation or key-creation call. The only
related endpoint, `GET /get-api-key-info`, is read-only. Resource provisioning *inside* a workspace
is fully automated already. Only the workspace and its key are blocked. A partner or enterprise
route is not described anywhere public; that one point is unverified.

**Safest next step:** keep the single-workspace design Retell recommends for SaaS. Give prod its own
workspace and IP-restricted key this week, since today dev, staging and prod share one. Send Retell
partnerships the six questions in section 11, and revisit only on a written yes.

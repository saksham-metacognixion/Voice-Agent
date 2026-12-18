# Postman collection

- `voice-agent-portal.postman_collection.json` — every customer-facing route of the API (D1–D6), grouped by module, with Hinglish descriptions and test scripts that capture ids into the environment. 82 requests across 14 folders; every path is checked against the real Fastify router.
- `voice-agent-portal.local.postman_environment.json` — variables for a local API (`http://localhost:4000`).
- `d16-p2.postman_collection.json` + `d16-p2.postman_environment.json` — D16 (ADR 0028): transfer billing as two legs (signed `transfer_*` webhooks, duplicates, reverse order, an unanswered transfer), knowledge use per call and `GET /agents/:id/knowledge/stats`, per-number hours with special dates and the inbound `hours` decline, SIP re-verify, and the guards. 40 requests, Hinglish descriptions; folder A fills `workspace_id`, `agent_id`, `to_number` and the number ids itself; every webhook request signs its own body with `retell_api_key`. Setup is in the collection's description; run the folders in order with the worker running.
- `d26-leads-funnels.postman_collection.json` + `d26-leads-funnels.local.postman_environment.json` — Leads funnels and stages (CRM §5, ADR 0053): templates, the default funnel, create and edit a funnel, stages added, edited, reordered and deleted, archive. 33 requests, local only; the `leads` flag must be on for the workspace (`pnpm --filter @portal/api leads:flag <workspace_id> on`), and the workspace on a plan with more than one funnel (`pnpm --filter @portal/api leads:plan <workspace_id> pro`, dev only: a new workspace is on trial, one funnel).
- `d27-leads.postman_collection.json` + `d27-leads.local.postman_environment.json` — the leads API (CRM §13 Leads, C1/C2, ADR 0053 §10): create, the table with filters, search and pages, the board, the card and its timeline, edit, stage moves, notes, hand-off, do-not-call, merge, bulk, CSV export, delete. 55 requests with 132 checks, local only, same flag and plan. Each run picks new fictional numbers and deletes its own leads, so it can be run again from folder A. The description lists what an editor, a viewer and a workspace with the flag off get, and what is not built yet (call now, import, the screens).
- `d40-zoho-connection.postman_collection.json` + `d40-zoho-connection.local.postman_environment.json` — the Zoho CRM connection (ADR 0055): Zoho listed beside HubSpot, the connect link and its cookie, the redirects that must not connect (no state, a made-up state, consent cancelled, the same redirect twice, a token server that is not Zoho's, an unknown data centre), and disconnect. 19 requests with 66 checks, local only; needs `ZOHO_CLIENT_ID` / `ZOHO_CLIENT_SECRET` in `.env`, the `leads` flag and a Growth plan or above. Folder D runs after a real sign-in, which the description explains (the portal has no Zoho button yet). Nothing is sent to Zoho CRM over the connection yet.

"Test with a transcript" (`POST /funnels/:id/test-decision`, ADR 0053 §13) is not in a collection yet: with the real generation model each request costs about 1 cent. To try it, send `{"transcript": "<the call, one speaker per line>", "stage_id": "<an open stage of the funnel>"}` with the D26 environment's headers; `pnpm --filter @portal/api verify:test-decision` runs six sample calls (about 6 cents, dev only).

## Setup

1. Import both files (File → Import).
2. Select the environment, set `access_token` (an Auth0 customer-tenant **access** token) and, for the auth webhook, `auth_action_secret` (= `AUTH0_CUSTOMER_ACTION_SECRET`).
3. Run in order: `POST /workspaces` → `GET /voices` → `POST /agents` → `PATCH /agents/:id/draft` → `POST /agents/:id/generate` → `GET /jobs/:id` → `POST /agents/:id/publish`. Each step's test script fills the next step's variable.
4. D6 continues from there: `POST /agents/:id/knowledge` (folder 6) → `PUT /agents/:id/phone-plan` (folder 7) → `POST /wallet/checkout` (folder 9) → `POST /agents/:id/activate` (folder 8) → poll `GET /agents/:id/activation` until `live` → `GET /numbers`.

Activation and provisioning really do spend money: buying a number costs $2/month on the Retell bill, so run folder 7's `POST /numbers/buy` and folder 8's activate against a dev workspace and release the number afterwards (`DELETE /numbers/:id`). `pnpm --filter @portal/api verify:d6` does the whole flow end to end and cleans up after itself.

Without an Auth0 tenant, mint a token from the e2e double (`backend/api/test/auth0-double.ts`) or point `AUTH0_CUSTOMER_DOMAIN` at any JWKS you control; the API only checks issuer, audience and signature.

Retell and Stripe webhooks need a real signature over the raw body — use the fixtures in `backend/api/test/fixtures/retell/` or the Stripe CLI rather than Postman for those.

SSE (`GET /events`, and `activation:{id}` in particular) does not stream in Postman — it buffers the response. Use `curl -N` with the same two headers.

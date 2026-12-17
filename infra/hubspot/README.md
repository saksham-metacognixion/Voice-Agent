# HubSpot app

The HubSpot app a workspace connects to from Settings → Integrations (ADR 0055, proposed).
HubSpot has no form for creating an app on this account: the app is the config in this folder,
uploaded with HubSpot's CLI (`@hubspot/cli`, a dev dependency of the repo).

One project per environment.

| Folder | App | Distribution | Redirect URL |
| --- | --- | --- | --- |
| `dev/` | Oraly (dev) | private, OAuth, allowlisted accounts | `http://localhost:4000/integrations/hubspot/callback` |
| `staging/` | Oraly (staging) | marketplace (unlisted), OAuth, any account, 25 installs | `https://api-staging.oraly.ai/integrations/hubspot/callback` |
| `prod/` | Oraly | marketplace (unlisted), OAuth, any account, 25 installs | `https://api.oraly.ai/integrations/hubspot/callback` |

## First upload

1. In HubSpot: Development → Keys → Personal access key. Create one.
2. In your own terminal, from the repo root: `pnpm exec hs account auth`, and paste the key at
   the prompt. It is stored in `~/.hscli/config.yml`, outside the repo.
3. `cd infra/hubspot/dev && pnpm exec hs project upload`.
4. In HubSpot: Development → Projects → oraly-dev → the app → Auth. Copy the client ID and the
   client secret into the repo-root `.env` as `HUBSPOT_CLIENT_ID` and `HUBSPOT_CLIENT_SECRET`,
   and set `HUBSPOT_REDIRECT_URI` to the redirect URL above.

A private app installs only into accounts on its allowlist (the project's settings in HubSpot).
The allowlist offers only HubSpot accounts the developer's own login belongs to, 10 at most.

A `marketplace` app installs into any account from its install link without being listed:
25 installs until HubSpot reviews it, after the Acceptable Use Policy is accepted on the app's
Distribution tab, and the person connecting types "I accept the risk" on HubSpot's warning.
Staging was switched from private on 15 Dec 2026 by uploading again (build 2): same app, same
client ID and secret.

## Staging

`staging/` was uploaded on 15 Dec 2026 (project `oraly-staging`, build 1). Its keys reach the
box through SSM like every other secret (ADR 0015): add three lines to the staging environment
file kept outside the repo, then push and deploy.

```
HUBSPOT_CLIENT_ID=<the app's client ID>
HUBSPOT_CLIENT_SECRET=<the app's client secret>
HUBSPOT_REDIRECT_URI=https://api-staging.oraly.ai/integrations/hubspot/callback
```

`infra/scripts/ssm-put-env.sh staging <file>`, then a deploy (a push to `develop`, or re-run
`deploy-staging`): the box reads SSM only when `deploy.sh` runs. Without the three keys the
Connect button answers "not available". A workspace also needs the `leads` flag and a plan with
integrations before it can connect.

## Production

`prod/` is written and **not uploaded yet** (15 Dec 2026). When production is ready for it:
`cd infra/hubspot/prod && pnpm exec hs project upload`, accept the Acceptable Use Policy on the
app's Distribution tab, then put its three keys in the production environment file as for
staging, with `HUBSPOT_REDIRECT_URI=https://api.oraly.ai/integrations/hubspot/callback`. It is
a separate app from staging's, with its own client ID and secret, and its 25 installs are real
customers: ask HubSpot for its review before that many have connected.

## Changing the app

Edit `src/app/app-hsmeta.json` and upload again. A redirect URL must be HTTPS, except
`http://localhost`.

**A new scope is uploaded before the API that asks for it is deployed.** The consent URL lists
every scope in `HUBSPOT_SCOPES`, and HubSpot refuses one the app does not declare, so nobody
could connect in between. An account that connected earlier keeps its old grant until its owner
connects again.

`crm.lists.read` was added to all three projects on 17 Dec 2026 (bringing a list's contacts in
as leads, ADR 0055 inbound) and **none of them has been uploaded with it yet**.

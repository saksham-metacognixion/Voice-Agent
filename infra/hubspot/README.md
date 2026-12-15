# HubSpot app

The HubSpot app a workspace connects to from Settings → Integrations (ADR 0055, proposed).
HubSpot has no form for creating an app on this account: the app is the config in this folder,
uploaded with HubSpot's CLI (`@hubspot/cli`, a dev dependency of the repo).

One project per environment. Only `dev/` exists so far.

| Folder | App | Distribution | Redirect URL |
| --- | --- | --- | --- |
| `dev/` | Oraly (dev) | private, OAuth, allowlisted accounts | `http://localhost:4000/integrations/hubspot/callback` |

## First upload

1. In HubSpot: Development → Keys → Personal access key. Create one.
2. In your own terminal, from the repo root: `pnpm exec hs account auth`, and paste the key at
   the prompt. It is stored in `~/.hscli/config.yml`, outside the repo.
3. `cd infra/hubspot/dev && pnpm exec hs project upload`.
4. In HubSpot: Development → Projects → oraly-dev → the app → Auth. Copy the client ID and the
   client secret into the repo-root `.env` as `HUBSPOT_CLIENT_ID` and `HUBSPOT_CLIENT_SECRET`,
   and set `HUBSPOT_REDIRECT_URI` to the redirect URL above.

A private app installs only into accounts on its allowlist (the project's settings in HubSpot).

## Changing the app

Edit `src/app/app-hsmeta.json` and upload again. A redirect URL must be HTTPS, except
`http://localhost`.

# 0051 — Google Calendar: connecting the account and choosing a calendar (27 Nov 2026)

## Problem
Booking during a call (ClickUp "Google Calendar integration", ADR 0050) starts with the business
connecting its own Google account and choosing the calendar appointments go into. This is that
first piece: the connection, the calendar choice and the disconnect. Availability, booking and the
portal screens are their own subtasks and are not here.

The task fixed three things: the business's own account (not a service account of ours), one
calendar, and the three permissions settled on 26 Nov. The rest is decided below.

## Decision

1. **One connection per workspace** (`calendar_connections`, `tenant_id` unique). The calendar
   belongs to the business, like everything billable (§15), not to the member who connected it.
   `connected_by` is kept for the screen and the audit log and survives that member leaving.
2. **Only `GoogleCalendarGateway` talks to Google**, as `RetellGateway` does for the voice platform
   (`modules/calendar`). It is plain HTTPS against three endpoints (token, revoke, calendar list);
   an SDK was not worth a dependency. Tokens go out in a form body or an `Authorization` header,
   never in a URL, and its errors (`GoogleGrantRevoked`, `GoogleUnavailable`) never carry Google's
   response body. Every request is bounded at 8 s.
3. **The three permissions, all or nothing** (`GOOGLE_CALENDAR_SCOPES` in `@portal/schemas`):
   `calendar.freebusy`, `calendar.events.owned`, `calendar.calendarlist.readonly`. Google's consent
   screen lets a person untick one. The callback compares what was *granted* with what was asked
   (`missingScopes`) and a partial consent is refused whole (`scopes_missing`) and revoked: a
   connection that can read availability but not book would look connected and fail on a call.
4. **The connect link is a one-time handle, not a signed value.** `POST /calendar/google/connect`
   (owner/admin, verified email) puts `{workspace, user}` in Redis under 32 random bytes for ten
   minutes (`calendar:connect:{state}`) and answers Google's URL with that value as `state`. The
   callback reads and deletes it; of two redirects with the same state only the one whose delete
   removed the key goes on. Redis silent = the connect answers `503`, because without the entry the
   redirect back could not be tied to a workspace.
   **The link works only in the browser that asked for it** (review, 27 Nov). The state names a
   workspace and a link can be forwarded: whoever finished the consent would attach their own
   Google account to the sender's workspace. The connect answer therefore sets a cookie
   (`connect-cookie.ts`: `gcal_<16 hex of the state's hash>`, 32 random bytes, `HttpOnly`,
   `SameSite=Lax`, host-only, `Path=/calendar/google/callback`, ten minutes, `Secure` when the
   redirect URI is https), Redis keeps its SHA-256 beside the state, and the callback answers
   `expired` to a redirect without the matching cookie, before Google is asked anything. One
   cookie per attempt, so two tabs do not overwrite each other. The portal sends this one request
   with `credentials: 'include'` (`startGoogleCalendarConnect` in `api-client/src/calendar-connect.ts`,
   `client: false` in the manifest); the API's CORS already allowed credentials. **The redirect
   URI must be on the origin the portal calls the API on**, or the cookie never comes back.
5. **The callback is public and always a redirect** (`GET /calendar/google/callback`). The browser
   arrives from Google with no token of ours. It ends at
   `<PORTAL_URL>/app/settings/?tab=calendar&google=<outcome>` with `connected`, `denied` (Cancel),
   `scopes_missing`, `expired` (unknown, used or stale state) or `failed`, `cache-control: no-store`
   and `referrer-policy: no-referrer`. It never answers JSON to a person and never names a reason
   beyond those five.
6. **A failed connection leaves nothing at Google, unless revoking could break a working one.**
   Whatever goes wrong after Google issued a grant (no refresh token, a missing permission, the
   member demoted while at Google, a database error), the grant is revoked before the redirect.
   The exception (review, 27 Nov): revoking any token ends the account's whole grant, so a failed
   attempt by the account that is already connected would kill the stored refresh token while the
   row still read `active`. `mayRevoke` reads the row at that moment and revokes only when the
   workspace has no `active` connection or the attempt is known to be a different account; an
   account that cannot be named is left alone. For the same account nothing extra is left at
   Google: it is the one grant.
7. **The person must still be owner or admin when the browser comes back.** Ten minutes can pass
   at Google; the membership is read again before anything is stored.
8. **The refresh token is envelope-encrypted; access tokens are not stored.**
   `CalendarTokenCipher` (`modules/crypto`) seals it with a fresh AES-256-GCM data key wrapped by
   the same master as SIP passwords (`customerSecretsWrapper`: KMS in staging and prod, the local
   key in dev and tests, refused in prod). The AAD is `calendar_connections:<workspace id>:refresh_token`,
   so an envelope copied to another workspace's row does not open and a SIP envelope cannot be
   opened as a token.
   An access token is minted when needed (`CalendarService.accessFor`) and lives on the stack.
   The variables keep their `SIP_CREDENTIALS_*` names: every environment already has them set,
   and one master for "secrets we hold for a customer" is one KMS grant to audit.
9. **`prompt=consent` and `access_type=offline` on every connect**, including a reconnect. Without
   them Google issues no refresh token to an account that has granted us access before.
10. **The account's address comes from the calendar list.** The primary calendar's id is the
    account's email, which the list permission already returns. `openid email` is not requested:
    a fourth permission on the consent screen for a label. When no listed entry is flagged
    primary (the list is walked for four pages of 250), `calendarList/primary` is asked by name
    (`GoogleCalendarGateway.accountEmail`); an address Google does not give is stored as null.
11. **Only calendars the account owns are offered** (`minAccessRole=owner`). `calendar.events.owned`
    cannot create an event anywhere else, so a calendar shared with the account would be a choice
    that fails at the first booking. `PUT /calendar/google/calendar` re-reads the list from Google
    and refuses an id that is not in it (`422`, field `calendar_id`). The name and time zone are
    stored with the id.
12. **Connecting again.** The same account (same primary address) keeps its chosen calendar when
    Google still lists it, and the old token is **not** revoked: revoking any token of a grant ends
    the whole grant for that account and client, the new token included. A different account
    clears the choice and the old account's grant is revoked, since nothing of ours uses it any more.
    "Different" means both addresses are known and differ: with either unknown the choice is
    cleared but the old token is not revoked, because it may be the grant just renewed.
13. **A grant Google refuses is a state, not an error to retry.** `invalid_grant` on a refresh (or
    a 401 on the list, or an envelope that does not open) marks the connection `needs_reconnect`
    once, with an audit row, and every route answers `409 CALENDAR_RECONNECT_REQUIRED` from then on
    without asking Google again. A timeout, a 5xx or a 429 is `503 UPSTREAM_UNAVAILABLE` and
    changes nothing. An app in Google's testing mode reaches this state seven days after consent.
    "Does not open" is `EnvelopeUnreadable` only (malformed, another master, failed
    authentication, KMS `InvalidCiphertextException` / `IncorrectKeyException`). A key service
    that throttled, timed out or denied the call is also a `503` and marks nothing: the token
    may be fine, and a few seconds of KMS trouble must not cost the owner a new consent.
14. **Disconnect deletes our copy whether or not Google could be told**
    (`DELETE /calendar/google` → `{disconnected, revoked}`), the rule force-logout follows
    (ADR 0021). `revoked: false` lets the screen send the owner to their Google account.
    Google's `400 invalid_token` counts as revoked: it already holds nothing, which is the usual
    case for a `needs_reconnect` connection.
15. **Unconfigured is off.** With no `GOOGLE_OAUTH_CLIENT_ID` / `_SECRET` / `_REDIRECT_URI`, or no
    master key, `GET /calendar` answers `available: false` and the other routes `503
    NOT_CONFIGURED`. There is no feature flag and no plan gate yet: which packs get booking is open
    decision 6 on the task, and production has no client configured until Google has verified the app.
16. **Audit**: `calendar.connected`, `calendar.reconnected`, `calendar.selected`,
    `calendar.disconnected` (actor, IP) and `calendar.reconnect_required` (no actor). The account
    address and the calendar name are in `meta`; no token is.

## Routes
| Route | Who | Answers |
| --- | --- | --- |
| `GET /calendar` | any member | `calendarOverview`: `available`, `connection` (account, status, calendar, connected at and by) |
| `POST /calendar/google/connect` | owner, admin, verified | `{url}` and the attempt's cookie; `NOT_CONFIGURED`, `UPSTREAM_UNAVAILABLE` |
| `GET /calendar/google/callback` | public | 302 to the portal |
| `GET /calendar/google/calendars` | owner, admin | owned calendars with `primary`, `selected` |
| `PUT /calendar/google/calendar` | owner, admin | `calendarOverview`; `VALIDATION_FAILED` |
| `DELETE /calendar/google` | owner, admin | `{disconnected, revoked}` |

The last three also answer `CALENDAR_NOT_CONNECTED` and, the two that read Google,
`CALENDAR_RECONNECT_REQUIRED`. The owner/admin writes are covered by the money-at-risk MFA rule in
`WorkspaceGuard` like every other non-GET (ADR 0036). A view-as session cannot connect, choose or
disconnect (read-only).

## Configuration
`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI` (must equal an
"Authorized redirect URI" of the client exactly; a dev box defaults to
`http://localhost:<API_PORT>/calendar/google/callback`; its origin must be the one the portal
calls the API on, for the attempt's cookie). They reach staging through
`infra/scripts/ssm-put-env.sh` like every other secret (ADR 0015). `pnpm doctor` lists them.

## Checked
- `test/d24-calendar.e2e.test.ts` (32 cases; the 27 Nov review added: a link finished in another
  browser, one attempt's cookie on another, a failed attempt beside a working connection for the
  same, a different and an unnamed account, a key service outage against an envelope that cannot
  open, and a disconnect after Google dropped the grant). Google is substituted at the HTTP boundary, so the
  real gateway runs: the consent URL; the row after the redirect, with the token unreadable in it
  and the envelope bound to its workspace; one-time state; Cancel; a permission unticked; no refresh
  token; an outage; the member demoted while at Google; owned calendars only; the choice and its
  refusals; roles; workspace isolation; same and different account on reconnect; a refused grant
  marked once; an outage not marking; disconnect with and without Google.
- `google-calendar.gateway.test.ts`, `google.config.test.ts`, `shared/schemas/src/calendar.test.ts`.
- `backend/db/test/rls.e2e.test.ts`: `calendar_connections` in the isolation matrix.
- **Against Google itself, 27 Nov** (`pnpm --filter @portal/api verify:google`, the dev client
  in testing mode, one Google Workspace account on a local workspace): the consent screen with
  the three permissions, the redirect back answered `connected`, the account's address read from
  its primary calendar, one owned calendar listed with its time zone (`Asia/Kolkata`), the
  calendar chosen, `calendar.connected` and `calendar.selected` audited, three scopes stored and
  the token an envelope. The first attempt was refused `redirect_uri_mismatch` until
  `http://localhost:4000/calendar/google/callback` was added to the client. Not exercised
  against Google: Cancel, an unticked permission, a revoked grant, disconnect, a personal Gmail
  account. Those are covered by the stand-in only.

## Consequences
- `calendar_connections` is the first table holding a credential to someone else's system that we
  use unattended. A database dump holds envelopes only; the master is the thing to protect.
- A workspace export or delete request (ADR 0032) does not cover this table yet. Disconnecting is
  the customer's way to remove it; the §17 anonymisation job must delete and revoke it.
- `verify:google` answers the redirect itself and hands `finishConnect` the key a browser would
  hold in the cookie; with the API running on that port it stops, since the API would refuse a
  redirect for an attempt no browser started.
- **The portal screen** is Settings → Calendar (`calendar-tab.tsx`, `src/dashboard/calendar-view.ts`,
  27 Nov). Any member reads it; owner/admin connect, choose and disconnect. It says plainly that the
  agent does not book yet, names the three permissions before Google does, reads `?google=` once
  and removes it, sends `MFA_REQUIRED` to the step-up page, flips to "Connect again" when the list
  answers `CALENDAR_RECONNECT_REQUIRED`, and after a disconnect Google did not confirm links to the
  person's Google account to remove access there. Booking hours, length and buffers join this tab
  with their own subtask.

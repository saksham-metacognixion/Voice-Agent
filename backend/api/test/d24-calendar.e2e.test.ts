import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { GOOGLE_CALENDAR_SCOPES } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CalendarTokenCipher } from '../src/modules/crypto';
import { GoogleCalendarGateway } from '../src/modules/calendar';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * ADR 0051 end to end: a workspace connects its Google account, chooses a calendar and
 * disconnects. Google is the one thing substituted, and at the HTTP boundary: the real
 * `GoogleCalendarGateway` runs against `FakeGoogle`, so its request shapes and its reading
 * of Google's answers are under test too.
 *
 * The exit check is the first describe: after the redirect back from Google the workspace
 * has an active connection whose refresh token is not readable in the database.
 *
 * Needs Postgres, Redis and the seed (pnpm infra:up && pnpm db:deploy && pnpm db:seed).
 */

process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client.apps.googleusercontent.com';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';
process.env.GOOGLE_OAUTH_REDIRECT_URI = 'https://api.test/calendar/google/callback';
process.env.PORTAL_URL = 'https://app.test';

interface FakeAccount {
  email: string;
  /** Calendars as Google's calendarList would answer them, before `minAccessRole`. */
  calendars: { id: string; summary: string; accessRole: string; primary?: boolean; timeZone?: string; deleted?: boolean; summaryOverride?: string }[];
  /** What the person left ticked on the consent screen. */
  granted: readonly string[];
}

/** Google's token, revoke and calendarList endpoints, as far as the gateway uses them. */
class FakeGoogle {
  private codes = new Map<string, FakeAccount>();
  private refreshTokens = new Map<string, FakeAccount>();
  private accessTokens = new Map<string, FakeAccount>();
  private n = 0;
  revoked: string[] = [];
  requests: { url: string; body: string; authorization: string | null }[] = [];
  /** Set to make one endpoint answer 500 (`token`, `calendarList`, `primary`, `revoke`). */
  down = new Set<string>();
  issueRefreshToken = true;

  codeFor(account: FakeAccount): string {
    const code = `code-${++this.n}`;
    this.codes.set(code, account);
    return code;
  }

  /** The owner removed our access in their Google account. */
  revokeGrantOf(account: FakeAccount): void {
    for (const [token, owner] of this.refreshTokens) if (owner === account) this.refreshTokens.delete(token);
  }

  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    const authorization = new Headers(init?.headers).get('authorization');
    this.requests.push({ url: input, body, authorization });
    const form = new URLSearchParams(body);
    const answer = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });

    if (url.pathname === '/token') {
      if (this.down.has('token')) return answer(500, { error: 'internal_failure' });
      if (form.get('client_id') !== process.env.GOOGLE_OAUTH_CLIENT_ID || form.get('client_secret') !== process.env.GOOGLE_OAUTH_CLIENT_SECRET) return answer(401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        const account = this.codes.get(form.get('code') ?? '');
        if (!account || form.get('redirect_uri') !== process.env.GOOGLE_OAUTH_REDIRECT_URI) return answer(400, { error: 'invalid_grant' });
        this.codes.delete(form.get('code')!);
        const access = `access-${++this.n}`;
        this.accessTokens.set(access, account);
        const refresh = `refresh-${++this.n}-${account.email}`;
        if (this.issueRefreshToken) this.refreshTokens.set(refresh, account);
        return answer(200, { access_token: access, expires_in: 3599, scope: account.granted.join(' '), token_type: 'Bearer', ...(this.issueRefreshToken ? { refresh_token: refresh } : {}) });
      }
      const account = this.refreshTokens.get(form.get('refresh_token') ?? '');
      if (!account) return answer(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      const access = `access-${++this.n}`;
      this.accessTokens.set(access, account);
      return answer(200, { access_token: access, expires_in: 3599, scope: account.granted.join(' '), token_type: 'Bearer' });
    }

    if (url.pathname === '/revoke') {
      if (this.down.has('revoke')) return answer(500, {});
      const token = form.get('token') ?? '';
      this.revoked.push(token);
      const account = this.refreshTokens.get(token) ?? this.accessTokens.get(token);
      if (!account) return answer(400, { error: 'invalid_token' });
      // Revoking any token ends the whole grant of that account.
      this.revokeGrantOf(account);
      return answer(200, {});
    }

    if (url.pathname === '/calendar/v3/users/me/calendarList/primary') {
      if (this.down.has('primary')) return answer(500, { error: { code: 500 } });
      const account = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!account) return answer(401, { error: { code: 401 } });
      if (!account.granted.includes(GOOGLE_CALENDAR_SCOPES[2]!)) return answer(403, { error: { code: 403 } });
      return answer(200, { kind: 'calendar#calendarListEntry', id: account.email, primary: true });
    }

    if (url.pathname === '/calendar/v3/users/me/calendarList') {
      if (this.down.has('calendarList')) return answer(500, { error: { code: 500 } });
      const account = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!account) return answer(401, { error: { code: 401 } });
      const owned = account.calendars.filter((c) => url.searchParams.get('minAccessRole') !== 'owner' || c.accessRole === 'owner');
      return answer(200, { kind: 'calendar#calendarList', items: owned });
    }
    return answer(404, {});
  };
}

const account = (email: string, over: Partial<FakeAccount> = {}): FakeAccount => ({
  email,
  granted: GOOGLE_CALENDAR_SCOPES,
  calendars: [
    { id: email, summary: email, accessRole: 'owner', primary: true, timeZone: 'America/Toronto' },
    { id: 'bookings@group.calendar.google.com', summary: 'Bookings', accessRole: 'owner', timeZone: 'America/Vancouver' },
    { id: 'shared@group.calendar.google.com', summary: 'A colleague’s calendar', accessRole: 'writer', timeZone: 'America/Toronto' },
    { id: 'old@group.calendar.google.com', summary: 'Old', accessRole: 'owner', deleted: true },
  ],
  ...over,
});

let h: D5Harness;
let app: NestFastifyApplication;
let google: FakeGoogle;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
});

beforeEach(() => {
  google = new FakeGoogle();
  (app.get(GoogleCalendarGateway) as unknown as { fetch: FakeGoogle['fetch'] }).fetch = google.fetch;
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

/** The cookies of the browser that pressed "Connect", by `state`: what it sends back with Google's redirect. */
const browser = new Map<string, string>();

/** POST connect as the owner and return the `state` Google would hand back. The browser keeps the cookie. */
async function startConnect(ws: TestWorkspace, sub = ws.sub): Promise<{ state: string; url: URL; setCookie: string }> {
  const res = await app.inject({ method: 'POST', url: '/calendar/google/connect', headers: await auth(sub, ws.workspaceId) });
  expect(res.statusCode).toBe(200);
  const url = new URL((res.json() as { url: string }).url);
  const state = url.searchParams.get('state')!;
  const setCookie = String(res.headers['set-cookie'] ?? '');
  browser.set(state, setCookie.split(';')[0]!);
  return { state, url, setCookie };
}

/**
 * Google's redirect back, as the browser that started the attempt would follow it (with
 * its cookie). `cookie: null` is another browser: someone the link was handed to.
 */
async function comeBack(query: Record<string, string>, opts: { cookie?: string | null } = {}): Promise<{ status: number; outcome: string | null; location: string }> {
  const cookie = opts.cookie === undefined ? browser.get(query.state ?? '') : opts.cookie;
  const res = await app.inject({ method: 'GET', url: `/calendar/google/callback?${new URLSearchParams(query).toString()}`, headers: cookie ? { cookie } : {} });
  const location = String(res.headers.location ?? '');
  return { status: res.statusCode, outcome: location ? new URL(location).searchParams.get('google') : null, location };
}

async function connect(ws: TestWorkspace, who: FakeAccount): Promise<void> {
  const { state } = await startConnect(ws);
  expect((await comeBack({ state, code: google.codeFor(who) })).outcome).toBe('connected');
}

const rowOf = (ws: TestWorkspace) => adminDb.calendarConnection.findUnique({ where: { tenantId: ws.workspaceId } });
const audits = (ws: TestWorkspace, action: string) => adminDb.auditLog.findMany({ where: { tenantId: ws.workspaceId, action } });

describe('connecting a Google account (exit check)', () => {
  it('sends the owner to Google asking for offline access to exactly the three calendar permissions', async () => {
    const ws = await createWorkspace('cal-url');
    const { url, state } = await startConnect(ws);
    expect(`${url.origin}${url.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe(process.env.GOOGLE_OAUTH_CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(process.env.GOOGLE_OAUTH_REDIRECT_URI);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('scope')!.split(' ').sort()).toEqual([...GOOGLE_CALENDAR_SCOPES].sort());
    expect(state).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    // Nothing is stored until Google sends the browser back.
    expect(await rowOf(ws)).toBeNull();
  });

  it('stores an active connection after the redirect back, with the refresh token encrypted at rest', async () => {
    const ws = await createWorkspace('cal-ok');
    const dana = account('dana@mapledental.example');
    const { state } = await startConnect(ws);
    const back = await comeBack({ state, code: google.codeFor(dana) });
    expect(back.status).toBe(302);
    expect(back.location).toBe('https://app.test/app/settings/?tab=calendar&google=connected');

    const row = (await rowOf(ws))!;
    expect(row).toMatchObject({ provider: 'google', accountEmail: 'dana@mapledental.example', status: 'active', calendarId: null, connectedBy: ws.userId });
    expect([...row.scopes].sort()).toEqual([...GOOGLE_CALENDAR_SCOPES].sort());

    // The token Google issued is nowhere in the row; the envelope opens to it, for this workspace only.
    expect(JSON.stringify(row)).not.toContain('refresh-');
    const cipher = app.get(CalendarTokenCipher);
    expect(await cipher.open(ws.workspaceId, row.refreshTokenJson)).toMatch(/^refresh-\d+-dana@mapledental\.example$/);
    const other = await createWorkspace('cal-other');
    await expect(cipher.open(other.workspaceId, row.refreshTokenJson)).rejects.toThrow();

    const [audit] = await audits(ws, 'calendar.connected');
    expect(audit).toMatchObject({ actorUserId: ws.userId, targetId: row.id });
    expect(JSON.stringify(audit!.metaJson)).not.toContain('refresh-');
    expect(google.revoked).toEqual([]);

    const overview = await call('GET', '/calendar', await auth(ws.sub, ws.workspaceId));
    expect(overview.body).toMatchObject({ available: true, connection: { provider: 'google', account_email: 'dana@mapledental.example', status: 'active', calendar: null, connected_by: 'cal-ok' } });
    expect(JSON.stringify(overview.body)).not.toMatch(/refresh|token/i);
  });

  it('never puts a token in a URL', async () => {
    const ws = await createWorkspace('cal-urls');
    await connect(ws, account('urls@example.test'));
    await call('GET', '/calendar/google/calendars', await auth(ws.sub, ws.workspaceId));
    for (const r of google.requests) expect(r.url).not.toMatch(/refresh-|access-|test-client-secret/);
  });
});

describe('the redirect back from Google', () => {
  it('connects nothing when the link is finished in another browser, and asks Google nothing', async () => {
    const ws = await createWorkspace('cal-forwarded');
    const { state, setCookie } = await startConnect(ws);
    expect(setCookie).toMatch(/^gcal_[0-9a-f]{16}=[A-Za-z0-9_-]{40,}; Max-Age=600; Path=\/calendar\/google\/callback; HttpOnly; SameSite=Lax; Secure$/);
    // The key is in the cookie only: not in the link, and Redis holds its hash.
    expect(state).not.toContain(setCookie.split(';')[0]!.split('=')[1]!);

    const victim = account('victim@example.test');
    const asked = google.requests.length;
    expect((await comeBack({ state, code: google.codeFor(victim) }, { cookie: null })).outcome).toBe('expired');
    expect((await comeBack({ state, code: google.codeFor(victim) }, { cookie: 'gcal_0000000000000000=guess' })).outcome).toBe('expired');
    expect(await rowOf(ws)).toBeNull();
    expect(google.requests.length).toBe(asked);
    // The attempt is spent: the right browser cannot finish it afterwards either.
    expect((await comeBack({ state, code: google.codeFor(victim) })).outcome).toBe('expired');
  });

  it('refuses one attempt’s cookie on another attempt', async () => {
    const ws = await createWorkspace('cal-crossed');
    const first = await startConnect(ws);
    const second = await startConnect(ws);
    expect((await comeBack({ state: second.state, code: google.codeFor(account('crossed@example.test')) }, { cookie: browser.get(first.state)! })).outcome).toBe('expired');
    // Two tabs do not overwrite each other: the first attempt still finishes with its own cookie.
    expect((await comeBack({ state: first.state, code: google.codeFor(account('crossed@example.test')) })).outcome).toBe('connected');
  });

  it('accepts a state once: a replayed redirect is expired and changes nothing', async () => {
    const ws = await createWorkspace('cal-replay');
    const dana = account('replay@example.test');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: google.codeFor(dana) })).outcome).toBe('connected');
    const first = (await rowOf(ws))!;
    expect((await comeBack({ state, code: google.codeFor(account('attacker@example.test')) })).outcome).toBe('expired');
    expect((await rowOf(ws))!.accountEmail).toBe(first.accountEmail);
  });

  it.each([
    ['a state that was never issued', { state: 'x'.repeat(43), code: 'whatever' }],
    ['no state at all', { code: 'whatever' }],
    ['a state that is not ours in shape', { state: '../../etc/passwd', code: 'whatever' }],
  ])('answers expired for %s and asks Google nothing', async (_label, query) => {
    const back = await comeBack(query as Record<string, string>);
    expect(back.status).toBe(302);
    expect(back.outcome).toBe('expired');
    expect(google.requests).toEqual([]);
  });

  it('answers denied when the person pressed Cancel, and the state is spent', async () => {
    const ws = await createWorkspace('cal-denied');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, error: 'access_denied' })).outcome).toBe('denied');
    expect(await rowOf(ws)).toBeNull();
    expect((await comeBack({ state, code: google.codeFor(account('late@example.test')) })).outcome).toBe('expired');
  });

  it('refuses a consent with a permission unticked, and revokes what Google issued', async () => {
    const ws = await createWorkspace('cal-scopes');
    const partial = account('partial@example.test', { granted: GOOGLE_CALENDAR_SCOPES.slice(0, 2) });
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: google.codeFor(partial) })).outcome).toBe('scopes_missing');
    expect(await rowOf(ws)).toBeNull();
    expect(google.revoked).toHaveLength(1);
    expect(google.revoked[0]).toMatch(/^refresh-/);
  });

  it('fails, storing nothing, when Google issues no refresh token or cannot be reached', async () => {
    const ws = await createWorkspace('cal-fail');
    google.issueRefreshToken = false;
    let { state } = await startConnect(ws);
    expect((await comeBack({ state, code: google.codeFor(account('norefresh@example.test')) })).outcome).toBe('failed');
    expect(google.revoked).toHaveLength(1);

    google.issueRefreshToken = true;
    google.down.add('token');
    ({ state } = await startConnect(ws));
    expect((await comeBack({ state, code: google.codeFor(account('down@example.test')) })).outcome).toBe('failed');
    expect(await rowOf(ws)).toBeNull();
  });

  it('fails and revokes when the person lost the right to connect while at Google', async () => {
    const ws = await createWorkspace('cal-demoted');
    const admin = await addMember(ws.workspaceId, 'cal-admin', 'admin');
    const { state } = await startConnect(ws, admin.sub);
    await adminDb.membership.updateMany({ where: { tenantId: ws.workspaceId, userId: admin.userId }, data: { role: 'viewer' } });
    expect((await comeBack({ state, code: google.codeFor(account('demoted@example.test')) })).outcome).toBe('failed');
    expect(await rowOf(ws)).toBeNull();
    expect(google.revoked).toHaveLength(1);
  });
});

describe('choosing a calendar', () => {
  it('lists the calendars the account owns, and only those', async () => {
    const ws = await createWorkspace('cal-list');
    await connect(ws, account('list@example.test'));
    const res = await call('GET', '/calendar/google/calendars', await auth(ws.sub, ws.workspaceId));
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { id: 'list@example.test', name: 'list@example.test', primary: true, timezone: 'America/Toronto', selected: false },
      { id: 'bookings@group.calendar.google.com', name: 'Bookings', primary: false, timezone: 'America/Vancouver', selected: false },
    ]);
  });

  it('stores the chosen calendar with its name and time zone, and audits it', async () => {
    const ws = await createWorkspace('cal-select');
    await connect(ws, account('select@example.test'));
    const headers = await auth(ws.sub, ws.workspaceId);
    const res = await call('PUT', '/calendar/google/calendar', headers, { calendar_id: 'bookings@group.calendar.google.com' });
    expect(res.status).toBe(200);
    expect(res.body.connection).toMatchObject({ calendar: { id: 'bookings@group.calendar.google.com', name: 'Bookings', timezone: 'America/Vancouver' } });
    expect(await audits(ws, 'calendar.selected')).toHaveLength(1);
    const list = await call('GET', '/calendar/google/calendars', headers);
    expect((list.body.items as { id: string; selected: boolean }[]).filter((c) => c.selected).map((c) => c.id)).toEqual(['bookings@group.calendar.google.com']);
  });

  it.each([
    ['a calendar the account can only write to', 'shared@group.calendar.google.com'],
    ['a calendar that does not exist', 'nobody@example.test'],
  ])('refuses %s with a field error', async (_label, calendarId) => {
    const ws = await createWorkspace('cal-bad');
    await connect(ws, account('bad@example.test'));
    const res = await call('PUT', '/calendar/google/calendar', await auth(ws.sub, ws.workspaceId), { calendar_id: calendarId });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', fields: [{ field: 'calendar_id' }] });
    expect((await rowOf(ws))!.calendarId).toBeNull();
  });
});

describe('roles and workspace isolation', () => {
  it('lets any member read the state and only owner/admin change it', async () => {
    const ws = await createWorkspace('cal-roles');
    await connect(ws, account('roles@example.test'));
    for (const role of ['editor', 'viewer'] as const) {
      const member = await addMember(ws.workspaceId, `cal-${role}`, role);
      const headers = await auth(member.sub, ws.workspaceId);
      expect((await call('GET', '/calendar', headers)).status).toBe(200);
      expect((await call('POST', '/calendar/google/connect', headers)).status).toBe(403);
      expect((await call('GET', '/calendar/google/calendars', headers)).status).toBe(403);
      expect((await call('PUT', '/calendar/google/calendar', headers, { calendar_id: 'roles@example.test' })).status).toBe(403);
      expect((await call('DELETE', '/calendar/google', headers)).status).toBe(403);
    }
    const admin = await addMember(ws.workspaceId, 'cal-admin2', 'admin');
    expect((await call('PUT', '/calendar/google/calendar', await auth(admin.sub, ws.workspaceId), { calendar_id: 'roles@example.test' })).status).toBe(200);
  });

  it('needs a token on every route but the callback', async () => {
    for (const [method, path] of [['GET', '/calendar'], ['POST', '/calendar/google/connect'], ['GET', '/calendar/google/calendars'], ['PUT', '/calendar/google/calendar'], ['DELETE', '/calendar/google']] as const) {
      expect((await call(method, path, {})).status).toBe(401);
    }
  });

  it('keeps one workspace’s connection out of another’s reach', async () => {
    const a = await createWorkspace('cal-a');
    const b = await createWorkspace('cal-b');
    await connect(a, account('a@example.test'));
    const asB = await auth(b.sub, b.workspaceId);
    expect((await call('GET', '/calendar', asB)).body.connection).toBeNull();
    expect((await call('GET', '/calendar/google/calendars', asB)).body.code).toBe('CALENDAR_NOT_CONNECTED');
    expect((await call('PUT', '/calendar/google/calendar', asB, { calendar_id: 'a@example.test' })).body.code).toBe('CALENDAR_NOT_CONNECTED');
    expect((await call('DELETE', '/calendar/google', asB)).body.code).toBe('CALENDAR_NOT_CONNECTED');
    // B's owner with A's workspace header is not a member there.
    expect((await call('GET', '/calendar', await auth(b.sub, a.workspaceId))).status).toBe(403);
    expect((await rowOf(a))!.status).toBe('active');
  });
});

describe('connecting again', () => {
  it('keeps the chosen calendar for the same account and does not revoke the renewed grant', async () => {
    const ws = await createWorkspace('cal-again');
    const dana = account('again@example.test');
    await connect(ws, dana);
    const headers = await auth(ws.sub, ws.workspaceId);
    await call('PUT', '/calendar/google/calendar', headers, { calendar_id: 'bookings@group.calendar.google.com' });
    const before = (await rowOf(ws))!;

    await connect(ws, dana);
    const after = (await rowOf(ws))!;
    expect(after.id).toBe(before.id);
    expect(after.calendarId).toBe('bookings@group.calendar.google.com');
    expect(google.revoked).toEqual([]);
    expect(await audits(ws, 'calendar.reconnected')).toHaveLength(1);
    // The new token is the one stored, and it works.
    expect((await call('GET', '/calendar/google/calendars', headers)).status).toBe(200);
  });

  it('drops the chosen calendar for a different account and ends the old account’s grant', async () => {
    const ws = await createWorkspace('cal-switch');
    await connect(ws, account('first@example.test'));
    const headers = await auth(ws.sub, ws.workspaceId);
    await call('PUT', '/calendar/google/calendar', headers, { calendar_id: 'bookings@group.calendar.google.com' });

    await connect(ws, account('second@example.test'));
    const after = (await rowOf(ws))!;
    expect(after).toMatchObject({ accountEmail: 'second@example.test', calendarId: null, calendarName: null, status: 'active' });
    expect(google.revoked).toHaveLength(1);
    expect(google.revoked[0]).toMatch(/first@example\.test$/);
  });
});

describe('a failed attempt beside a working connection', () => {
  // Revoking any token of an account ends its whole grant, the stored refresh token included.
  it('leaves the working connection alone when the same account fails to reconnect', async () => {
    const ws = await createWorkspace('cal-keep');
    const dana = account('keep@example.test');
    await connect(ws, dana);
    const headers = await auth(ws.sub, ws.workspaceId);

    // A permission unticked this time.
    let { state } = await startConnect(ws);
    expect((await comeBack({ state, code: google.codeFor({ ...dana, granted: GOOGLE_CALENDAR_SCOPES.slice(1) }) })).outcome).toBe('scopes_missing');
    // The list permission unticked, so the account cannot even be named.
    ({ state } = await startConnect(ws));
    expect((await comeBack({ state, code: google.codeFor({ ...dana, granted: GOOGLE_CALENDAR_SCOPES.slice(0, 2) }) })).outcome).toBe('scopes_missing');
    // Google's calendar list down.
    google.down = new Set(['calendarList', 'primary']);
    ({ state } = await startConnect(ws));
    expect((await comeBack({ state, code: google.codeFor(dana) })).outcome).toBe('failed');
    google.down.clear();

    expect(google.revoked).toEqual([]);
    expect((await rowOf(ws))!.status).toBe('active');
    expect((await call('GET', '/calendar/google/calendars', headers)).status).toBe(200);
  });

  it('still revokes the failed attempt of a different account', async () => {
    const ws = await createWorkspace('cal-keep2');
    await connect(ws, account('kept@example.test'));
    const { state } = await startConnect(ws);
    const other = account('other@example.test', { granted: GOOGLE_CALENDAR_SCOPES.slice(1) });
    expect((await comeBack({ state, code: google.codeFor(other) })).outcome).toBe('scopes_missing');
    expect(google.revoked).toHaveLength(1);
    expect(google.revoked[0]).toMatch(/other@example\.test$/);
    expect((await call('GET', '/calendar/google/calendars', await auth(ws.sub, ws.workspaceId))).status).toBe(200);
  });

  it('names the account without a primary entry in the list, and keeps the choice and the grant', async () => {
    const ws = await createWorkspace('cal-noprimary');
    const dana = account('noprimary@example.test');
    dana.calendars = dana.calendars.map((c) => ({ ...c, primary: false }));
    await connect(ws, dana);
    expect((await rowOf(ws))!.accountEmail).toBe('noprimary@example.test');
    const headers = await auth(ws.sub, ws.workspaceId);
    await call('PUT', '/calendar/google/calendar', headers, { calendar_id: 'bookings@group.calendar.google.com' });

    await connect(ws, dana);
    expect((await rowOf(ws))!.calendarId).toBe('bookings@group.calendar.google.com');
    expect(google.revoked).toEqual([]);
  });

  it('does not revoke the old token when the new account cannot be named', async () => {
    const ws = await createWorkspace('cal-unnamed');
    const dana = account('unnamed@example.test');
    await connect(ws, dana);
    dana.calendars = dana.calendars.map((c) => ({ ...c, primary: false }));
    google.down.add('primary');
    await connect(ws, dana);
    google.down.clear();
    expect(google.revoked).toEqual([]);
    expect((await rowOf(ws))!).toMatchObject({ status: 'active', accountEmail: null });
    expect((await call('GET', '/calendar/google/calendars', await auth(ws.sub, ws.workspaceId))).status).toBe(200);
  });
});

describe('a grant Google no longer accepts', () => {
  it('answers 503 and keeps the connection when the key service cannot be asked; marks it only for an envelope that cannot open', async () => {
    const ws = await createWorkspace('cal-kms');
    await connect(ws, account('kms@example.test'));
    const headers = await auth(ws.sub, ws.workspaceId);
    const cipher = app.get(CalendarTokenCipher);
    const open = cipher.open.bind(cipher);
    cipher.open = async () => {
      throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    };
    try {
      const res = await call('GET', '/calendar/google/calendars', headers);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('UPSTREAM_UNAVAILABLE');
    } finally {
      cipher.open = open;
    }
    expect((await rowOf(ws))!.status).toBe('active');
    expect(await audits(ws, 'calendar.reconnect_required')).toHaveLength(0);
    expect((await call('GET', '/calendar/google/calendars', headers)).status).toBe(200);

    // Another workspace's envelope in this row: it will never open here.
    const other = await createWorkspace('cal-kms2');
    await connect(other, account('kms2@example.test'));
    await adminDb.calendarConnection.update({ where: { tenantId: ws.workspaceId }, data: { refreshTokenJson: (await rowOf(other))!.refreshTokenJson as object } });
    expect((await call('GET', '/calendar/google/calendars', headers)).body.code).toBe('CALENDAR_RECONNECT_REQUIRED');
    expect((await rowOf(ws))!.status).toBe('needs_reconnect');
  });

  it('marks the connection once, answers CALENDAR_RECONNECT_REQUIRED, and stops asking Google', async () => {
    const ws = await createWorkspace('cal-revoked');
    const dana = account('revoked@example.test');
    await connect(ws, dana);
    google.revokeGrantOf(dana);
    const headers = await auth(ws.sub, ws.workspaceId);

    const first = await call('GET', '/calendar/google/calendars', headers);
    expect(first.status).toBe(409);
    expect(first.body.code).toBe('CALENDAR_RECONNECT_REQUIRED');
    expect((await rowOf(ws))!.status).toBe('needs_reconnect');

    const asked = google.requests.length;
    expect((await call('GET', '/calendar/google/calendars', headers)).body.code).toBe('CALENDAR_RECONNECT_REQUIRED');
    expect((await call('PUT', '/calendar/google/calendar', headers, { calendar_id: dana.email })).body.code).toBe('CALENDAR_RECONNECT_REQUIRED');
    expect(google.requests.length).toBe(asked);
    expect(await audits(ws, 'calendar.reconnect_required')).toHaveLength(1);
    expect((await call('GET', '/calendar', headers)).body.connection).toMatchObject({ status: 'needs_reconnect' });

    // Connecting again brings it back.
    await connect(ws, dana);
    expect((await rowOf(ws))!.status).toBe('active');
    expect((await call('GET', '/calendar/google/calendars', headers)).status).toBe(200);
  });

  it('does not mark the connection when Google is only unreachable', async () => {
    const ws = await createWorkspace('cal-down');
    await connect(ws, account('down2@example.test'));
    const headers = await auth(ws.sub, ws.workspaceId);
    for (const endpoint of ['token', 'calendarList']) {
      google.down = new Set([endpoint]);
      const res = await call('GET', '/calendar/google/calendars', headers);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('UPSTREAM_UNAVAILABLE');
      expect(JSON.stringify(res.body)).not.toMatch(/google|internal_failure/i);
    }
    expect((await rowOf(ws))!.status).toBe('active');
  });
});

describe('disconnecting', () => {
  it('revokes the grant at Google, deletes the row and audits it', async () => {
    const ws = await createWorkspace('cal-off');
    await connect(ws, account('off@example.test'));
    const headers = await auth(ws.sub, ws.workspaceId);
    const res = await call('DELETE', '/calendar/google', headers);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ disconnected: true, revoked: true });
    expect(await rowOf(ws)).toBeNull();
    expect(google.revoked).toHaveLength(1);
    expect(google.revoked[0]).toMatch(/off@example\.test$/);
    const [audit] = await audits(ws, 'calendar.disconnected');
    expect(audit!.metaJson).toMatchObject({ account: 'off@example.test', revoked: true });
    expect((await call('DELETE', '/calendar/google', headers)).body.code).toBe('CALENDAR_NOT_CONNECTED');
    expect((await call('GET', '/calendar', headers)).body.connection).toBeNull();
  });

  it('reports a grant Google already dropped as revoked', async () => {
    const ws = await createWorkspace('cal-off3');
    const dana = account('off3@example.test');
    await connect(ws, dana);
    google.revokeGrantOf(dana);
    const headers = await auth(ws.sub, ws.workspaceId);
    expect((await call('GET', '/calendar/google/calendars', headers)).body.code).toBe('CALENDAR_RECONNECT_REQUIRED');
    expect((await call('DELETE', '/calendar/google', headers)).body).toEqual({ disconnected: true, revoked: true });
  });

  it('still deletes our copy when Google cannot be told, and says so', async () => {
    const ws = await createWorkspace('cal-off2');
    await connect(ws, account('off2@example.test'));
    google.down.add('revoke');
    const res = await call('DELETE', '/calendar/google', await auth(ws.sub, ws.workspaceId));
    expect(res.body).toEqual({ disconnected: true, revoked: false });
    expect(await rowOf(ws)).toBeNull();
  });
});

import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type IntegrationsOverview, type PlanTier, ZOHO_SCOPES } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { IntegrationTokenCipher } from '../src/modules/crypto';
import { ZohoConfig, ZohoConnectionService, ZohoGateway } from '../src/modules/integrations';
import { RedisCache, redisKeys } from '../src/modules/redis';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';
import { type FakeZohoOrg, FakeZoho, zohoOrg } from './zoho-fixtures';

/*
 * ADR 0055, the Zoho CRM connection: a workspace connects its Zoho account in whichever data
 * centre it lives, sees it, loses it when Zoho refuses the grant, and disconnects. Zoho is the
 * one thing substituted, at the HTTP boundary: the real `ZohoGateway` runs against `FakeZoho`.
 *
 * The exit check is the first describe: after the redirect back the workspace has an active
 * connection whose refresh token is not readable in the database. Nothing here sends a lead.
 *
 * Needs Postgres, Redis and the seed (pnpm infra:up && pnpm db:deploy && pnpm db:seed).
 */

process.env.ZOHO_CLIENT_ID = 'test-zoho-client';
process.env.ZOHO_CLIENT_SECRET = 'test-zoho-secret';
process.env.ZOHO_CLIENT_SECRET_IN = 'test-zoho-secret-india';
process.env.ZOHO_REDIRECT_URI = 'https://api.test/integrations/zoho/callback';
process.env.PORTAL_URL = 'https://app.test';

let h: D5Harness;
let app: NestFastifyApplication;
let zoho: FakeZoho;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
});

beforeEach(() => {
  zoho = new FakeZoho();
  zoho.regionalSecrets = { in: 'test-zoho-secret-india' };
  (app.get(ZohoGateway) as unknown as { fetch: FakeZoho['fetch'] }).fetch = zoho.fetch;
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

/** A workspace that may connect: Leads on and a plan with integrations, unless told otherwise. */
async function workspace(label: string, opts: { leads?: boolean; planTier?: PlanTier } = {}): Promise<TestWorkspace> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: opts.planTier ?? 'growth' } });
  if (opts.leads !== false) {
    await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  }
  return ws;
}

/** The cookies of the browser that pressed "Connect", by `state`. */
const browser = new Map<string, string>();

async function startConnect(ws: TestWorkspace, sub = ws.sub): Promise<{ state: string; url: URL; setCookie: string }> {
  const res = await app.inject({ method: 'POST', url: '/integrations/zoho/connect', headers: await auth(sub, ws.workspaceId) });
  expect(res.statusCode, res.body).toBe(200);
  const url = new URL((res.json() as { url: string }).url);
  const state = url.searchParams.get('state')!;
  const setCookie = String(res.headers['set-cookie'] ?? '');
  browser.set(state, setCookie.split(';')[0]!);
  return { state, url, setCookie };
}

/** Zoho's redirect back, followed by the browser that started the attempt. `cookie: null` is another browser. */
async function comeBack(query: Record<string, string>, opts: { cookie?: string | null } = {}): Promise<{ status: number; outcome: string | null; location: string }> {
  const cookie = opts.cookie === undefined ? browser.get(query.state ?? '') : opts.cookie;
  const res = await app.inject({ method: 'GET', url: `/integrations/zoho/callback?${new URLSearchParams(query).toString()}`, headers: cookie ? { cookie } : {} });
  const location = String(res.headers.location ?? '');
  return { status: res.statusCode, outcome: location ? new URL(location).searchParams.get('zoho') : null, location };
}

async function connect(ws: TestWorkspace, org: FakeZohoOrg): Promise<void> {
  const { state } = await startConnect(ws);
  expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) })).outcome).toBe('connected');
}

const rowOf = (ws: TestWorkspace) => adminDb.integrationConnection.findUnique({ where: { tenantId_provider: { tenantId: ws.workspaceId, provider: 'zoho' } } });
const audits = (ws: TestWorkspace, action: string) => adminDb.auditLog.findMany({ where: { tenantId: ws.workspaceId, action } });
const storedToken = async (ws: TestWorkspace) => app.get(IntegrationTokenCipher).open(ws.workspaceId, 'zoho', (await rowOf(ws))!.refreshTokenJson);
const access = (ws: TestWorkspace) => app.get(ZohoConnectionService).accessFor(ws.workspaceId);

async function overview(ws: TestWorkspace, sub = ws.sub) {
  const res = await call('GET', '/integrations', await auth(sub, ws.workspaceId));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body as unknown as IntegrationsOverview).items;
}
const zohoItem = async (ws: TestWorkspace, sub = ws.sub) => (await overview(ws, sub)).find((i) => i.provider === 'zoho')!;

describe('connecting a Zoho CRM account (exit check)', () => {
  it('sends the owner to Zoho asking for exactly our permissions and a refresh token', async () => {
    const ws = await workspace('zo-url');
    const { url, state, setCookie } = await startConnect(ws);
    expect(`${url.origin}${url.pathname}`).toBe('https://accounts.zoho.com/oauth/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('test-zoho-client');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.test/integrations/zoho/callback');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('scope')!.split(',').sort()).toEqual([...ZOHO_SCOPES].sort());
    expect(url.toString()).not.toContain('test-zoho-secret');
    expect(state).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(setCookie).toMatch(/^zhc_[0-9a-f]{16}=/);
    expect(setCookie).toContain('Path=/integrations/zoho/callback');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(await rowOf(ws)).toBeNull();
  });

  it('never asks for permission to delete a lead', () => {
    expect(ZOHO_SCOPES.some((scope) => /\.(ALL|DELETE)$/.test(scope))).toBe(false);
  });

  it('stores an active connection after the redirect back, with the refresh token encrypted at rest', async () => {
    const ws = await workspace('zo-ok');
    const acme = zohoOrg('60011000001', 'us', 'Acme Dental');
    const { state } = await startConnect(ws);
    const back = await comeBack({ state, code: zoho.codeFor(acme), ...zoho.redirectOf(acme) });
    expect(back.status).toBe(302);
    expect(back.location).toBe('https://app.test/app/settings/?tab=integrations&app=zoho&zoho=connected');

    const row = (await rowOf(ws))!;
    expect(row).toMatchObject({ provider: 'zoho', accountId: '60011000001', accountName: 'Acme Dental', accountEmail: null, region: 'us', apiDomain: 'https://www.zohoapis.com', status: 'active', connectedBy: ws.userId });
    expect([...row.scopes].sort()).toEqual([...ZOHO_SCOPES].sort());
    const token = await storedToken(ws);
    expect(zoho.honours(token)).toBe(true);
    expect(JSON.stringify(row.refreshTokenJson)).not.toContain(token);

    expect(await zohoItem(ws)).toMatchObject({ available: true, connection: { status: 'active', account_id: '60011000001', account_name: 'Acme Dental' } });
    const [entry] = await audits(ws, 'integration.connected');
    expect(entry).toMatchObject({ actorUserId: ws.userId, targetId: row.id });
    expect(entry!.metaJson).toMatchObject({ provider: 'zoho', region: 'us' });
    expect(JSON.stringify(entry!.metaJson)).not.toContain(token);
  });

  it('keeps the client secret, the code and the tokens out of every address while connecting and refreshing', async () => {
    const ws = await workspace('zo-urls');
    await connect(ws, zohoOrg('60011000002'));
    await access(ws);
    expect(zoho.requests.length).toBeGreaterThan(0);
    for (const request of zoho.requests) expect(request.url).not.toMatch(/zaccess-|zrefresh-|zcode-|test-zoho-secret/);
  });

  it('answers nothing of the grant to the browser', async () => {
    const ws = await workspace('zo-body');
    await connect(ws, zohoOrg('60011000003'));
    const token = await storedToken(ws);
    const body = JSON.stringify(await overview(ws));
    expect(body).not.toContain(token);
    expect(body).not.toMatch(/zaccess-|zrefresh-|refresh_token|access_token|api_domain|region/);
  });

  it('lists HubSpot beside Zoho, each with its own connection', async () => {
    const ws = await workspace('zo-both');
    await connect(ws, zohoOrg('60011000004'));
    const items = await overview(ws);
    expect(items.map((i) => i.provider).sort()).toEqual(['hubspot', 'zoho']);
    expect(items.find((i) => i.provider === 'hubspot')!.connection).toBeNull();
    expect(await adminDb.integrationDelivery.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });
});

describe('data centres', () => {
  it('exchanges the code at the account’s own data centre and stores that region’s API address', async () => {
    const ws = await workspace('zo-eu');
    const org = zohoOrg('70022000001', 'eu');
    await connect(ws, org);
    expect(await rowOf(ws)).toMatchObject({ region: 'eu', apiDomain: 'https://www.zohoapis.eu' });
    expect(zoho.requests.filter((r) => r.url.endsWith('/oauth/v2/token')).map((r) => r.url)).toEqual(['https://accounts.zoho.eu/oauth/v2/token']);
    expect(zoho.requests.some((r) => r.url === 'https://www.zohoapis.eu/crm/v8/org')).toBe(true);
    await access(ws);
    expect(zoho.requests.at(-1)!.url).toBe('https://accounts.zoho.eu/oauth/v2/token');
  });

  it('uses a data centre’s own client secret when it has one', async () => {
    const ws = await workspace('zo-in');
    await connect(ws, zohoOrg('70022000002', 'in'));
    const exchange = zoho.requests.find((r) => r.url === 'https://accounts.zoho.in/oauth/v2/token')!;
    expect(new URLSearchParams(exchange.body).get('client_secret')).toBe('test-zoho-secret-india');
    expect(await rowOf(ws)).toMatchObject({ region: 'in', apiDomain: 'https://www.zohoapis.in' });
  });

  it('takes a redirect with no data centre named as the US', async () => {
    const ws = await workspace('zo-nodc');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: zoho.codeFor(zohoOrg('70022000003', 'us')) })).outcome).toBe('connected');
    expect(await rowOf(ws)).toMatchObject({ region: 'us' });
  });

  it('never sends the client secret to a token server the redirect made up', async () => {
    const org = zohoOrg('70022000004', 'eu');
    for (const forged of [
      { location: 'eu', 'accounts-server': 'https://accounts.zoho.eu.evil.example' },
      { location: 'eu', 'accounts-server': 'https://evil.example' },
      { location: 'eu', 'accounts-server': 'http://accounts.zoho.eu' },
      { location: 'xx', 'accounts-server': 'https://accounts.zoho.eu' },
      { location: 'cn', 'accounts-server': 'https://accounts.zoho.com.cn' },
    ]) {
      const ws = await workspace('zo-forged');
      const { state } = await startConnect(ws);
      const before = zoho.requests.length;
      expect((await comeBack({ state, code: zoho.codeFor(org), ...forged })).outcome, JSON.stringify(forged)).toBe('failed');
      expect(zoho.requests.length, JSON.stringify(forged)).toBe(before);
      expect(await rowOf(ws)).toBeNull();
    }
  });

  it('refuses a grant whose API address is not one of the data centre’s own, and deletes its token', async () => {
    const ws = await workspace('zo-api');
    zoho.apiDomainOverride = 'https://www.zohoapis.eu.evil.example';
    const org = zohoOrg('70022000005', 'eu');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) })).outcome).toBe('failed');
    expect(await rowOf(ws)).toBeNull();
    expect(zoho.revoked).toHaveLength(1);
    expect(zoho.requests.some((r) => r.url.includes('evil.example'))).toBe(false);
  });

  it('marks a stored connection for reconnecting rather than send a token to an address that is not Zoho’s', async () => {
    const ws = await workspace('zo-row');
    await connect(ws, zohoOrg('70022000006', 'eu'));
    await adminDb.integrationConnection.update({ where: { id: (await rowOf(ws))!.id }, data: { apiDomain: 'https://evil.example' } });
    const before = zoho.requests.length;
    await expect(access(ws)).rejects.toMatchObject({ code: 'INTEGRATION_RECONNECT_REQUIRED' });
    expect(zoho.requests.length).toBe(before);
    expect((await rowOf(ws))!.status).toBe('needs_reconnect');
  });
});

describe('a redirect that should not connect', () => {
  it('works once: the same redirect a second time is expired', async () => {
    const ws = await workspace('zo-once');
    const org = zohoOrg('80033000001');
    const { state } = await startConnect(ws);
    const query = { state, code: zoho.codeFor(org), ...zoho.redirectOf(org) };
    expect((await comeBack(query)).outcome).toBe('connected');
    expect((await comeBack(query)).outcome).toBe('expired');
  });

  it('refuses a redirect that arrives in another browser, before Zoho is asked anything', async () => {
    const ws = await workspace('zo-browser');
    const org = zohoOrg('80033000002');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) }, { cookie: null })).outcome).toBe('expired');
    expect(zoho.requests).toHaveLength(0);
    expect(await rowOf(ws)).toBeNull();
  });

  it('does not accept a state that HubSpot’s connect made, and leaves it for HubSpot', async () => {
    const ws = await workspace('zo-foreign');
    const state = 'h'.repeat(43);
    const redis = app.get(RedisCache);
    await redis.set(redisKeys.integrationConnectState(state), JSON.stringify({ workspaceId: ws.workspaceId, userId: ws.userId, browser: 'x' }), 60);
    expect((await comeBack({ state, code: zoho.codeFor(zohoOrg('80033000003')) }, { cookie: null })).outcome).toBe('expired');
    expect(await redis.get(redisKeys.integrationConnectState(state))).not.toBeNull();
    expect(zoho.requests).toHaveLength(0);
  });

  it('reads a cancelled consent as denied and stores nothing', async () => {
    const ws = await workspace('zo-denied');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, error: 'access_denied' })).outcome).toBe('denied');
    expect(zoho.requests).toHaveLength(0);
    expect(await rowOf(ws)).toBeNull();
  });

  it('tells an account with no Zoho CRM apart from a cancelled consent', async () => {
    const ws = await workspace('zo-no-crm');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, error: 'no_org' })).outcome).toBe('no_account');
    expect(zoho.requests).toHaveLength(0);
    expect(await rowOf(ws)).toBeNull();
  });

  it('refuses a grant that lacks a permission and deletes its token at Zoho', async () => {
    const ws = await workspace('zo-scopes');
    zoho.grantedScope = ZOHO_SCOPES.filter((s) => s !== 'ZohoCRM.modules.leads.UPDATE').join(' ');
    const org = zohoOrg('80033000004');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) })).outcome).toBe('scopes_missing');
    expect(await rowOf(ws)).toBeNull();
    expect(zoho.revoked).toHaveLength(1);
  });

  it('reads a grant with no Zoho CRM permission in it as an account with no Zoho CRM', async () => {
    const ws = await workspace('zo-search-only');
    zoho.grantedScope = 'ZohoSearch.securesearch.READ';
    const org = zohoOrg('80033000014');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) })).outcome).toBe('no_account');
    expect(await rowOf(ws)).toBeNull();
    expect(zoho.revoked).toHaveLength(1);
  });

  it('records the permissions asked for when Zoho’s answer does not list them', async () => {
    const ws = await workspace('zo-noscope');
    zoho.grantedScope = null;
    await connect(ws, zohoOrg('80033000005'));
    expect([...(await rowOf(ws))!.scopes].sort()).toEqual([...ZOHO_SCOPES].sort());
  });

  it('fails without storing anything when Zoho cannot be reached, issues no refresh token or will not name the account', async () => {
    const org = zohoOrg('80033000006');
    for (const breakIt of [() => zoho.down.add('token'), () => (zoho.issueRefreshToken = false), () => zoho.down.add('org')]) {
      zoho = new FakeZoho();
      (app.get(ZohoGateway) as unknown as { fetch: FakeZoho['fetch'] }).fetch = zoho.fetch;
      breakIt();
      const ws = await workspace('zo-broken');
      const { state } = await startConnect(ws);
      expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) })).outcome).toBe('failed');
      expect(await rowOf(ws)).toBeNull();
    }
  });

  it('deletes the token of an attempt that failed after it was issued', async () => {
    const ws = await workspace('zo-orphan');
    zoho.down.add('org');
    const org = zohoOrg('80033000007');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) })).outcome).toBe('failed');
    expect(zoho.revoked).toHaveLength(1);
  });

  it('stores nothing for a member demoted while at Zoho', async () => {
    const ws = await workspace('zo-demoted');
    const admin = await addMember(ws.workspaceId, 'zo-admin', 'admin');
    const { state } = await startConnect(ws, admin.sub);
    await adminDb.membership.updateMany({ where: { tenantId: ws.workspaceId, userId: admin.userId }, data: { role: 'viewer' } });
    const org = zohoOrg('80033000008');
    expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) })).outcome).toBe('failed');
    expect(await rowOf(ws)).toBeNull();
    expect(zoho.revoked).toHaveLength(1);
  });

  it('leaves a working connection untouched when a second attempt fails', async () => {
    const ws = await workspace('zo-second');
    const org = zohoOrg('80033000009');
    await connect(ws, org);
    const kept = await storedToken(ws);
    zoho.down.add('org');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) })).outcome).toBe('failed');
    expect(await storedToken(ws)).toBe(kept);
    expect(zoho.honours(kept)).toBe(true);
    expect((await rowOf(ws))!.status).toBe('active');
  });
});

describe('who may connect', () => {
  it('is owner and admin only', async () => {
    const ws = await workspace('zo-roles');
    for (const role of ['editor', 'viewer'] as const) {
      const member = await addMember(ws.workspaceId, `zo-${role}`, role);
      const headers = await auth(member.sub, ws.workspaceId);
      expect((await call('POST', '/integrations/zoho/connect', headers)).status, role).toBe(403);
      expect((await call('DELETE', '/integrations/zoho', headers)).status, role).toBe(403);
    }
    const admin = await addMember(ws.workspaceId, 'zo-admin', 'admin');
    expect((await call('POST', '/integrations/zoho/connect', await auth(admin.sub, ws.workspaceId))).status).toBe(200);
  });

  it('needs Leads for the workspace and a plan with integrations', async () => {
    const noLeads = await workspace('zo-noleads', { leads: false });
    expect((await call('POST', '/integrations/zoho/connect', await auth(noLeads.sub, noLeads.workspaceId))).body).toMatchObject({ code: 'LEADS_DISABLED' });
    const starter = await workspace('zo-starter', { planTier: 'starter' });
    expect((await call('POST', '/integrations/zoho/connect', await auth(starter.sub, starter.workspaceId))).body).toMatchObject({ code: 'INTEGRATION_NOT_IN_PLAN' });
  });

  it('says so when this environment has no Zoho client', async () => {
    const ws = await workspace('zo-unconfigured');
    const config = app.get(ZohoConfig) as unknown as { clientId: string };
    const held = config.clientId;
    config.clientId = '';
    try {
      expect((await call('POST', '/integrations/zoho/connect', await auth(ws.sub, ws.workspaceId))).body).toMatchObject({ code: 'NOT_CONFIGURED' });
      expect(await zohoItem(ws)).toMatchObject({ available: false, connection: null });
    } finally {
      config.clientId = held;
    }
  });

  it('keeps one workspace’s connection out of another’s reach', async () => {
    const mine = await workspace('zo-mine');
    const theirs = await workspace('zo-theirs');
    await connect(mine, zohoOrg('90044000001'));
    expect((await zohoItem(theirs)).connection).toBeNull();
    expect((await call('DELETE', '/integrations/zoho', await auth(theirs.sub, theirs.workspaceId))).body).toMatchObject({ code: 'INTEGRATION_NOT_CONNECTED' });
    await expect(access(theirs)).rejects.toMatchObject({ code: 'INTEGRATION_NOT_CONNECTED' });
    expect((await rowOf(mine))!.status).toBe('active');
    // The envelope is pinned to its workspace: copied to another row it does not open.
    const cipher = app.get(IntegrationTokenCipher);
    await expect(cipher.open(theirs.workspaceId, 'zoho', (await rowOf(mine))!.refreshTokenJson)).rejects.toThrow();
    await expect(cipher.open(mine.workspaceId, 'hubspot', (await rowOf(mine))!.refreshTokenJson)).rejects.toThrow();
  });
});

describe('reconnecting', () => {
  it('replaces the account and deletes the old account’s token at Zoho', async () => {
    const ws = await workspace('zo-replace');
    await connect(ws, zohoOrg('91055000001', 'us'));
    const old = await storedToken(ws);
    await connect(ws, zohoOrg('91055000002', 'eu'));
    expect(await rowOf(ws)).toMatchObject({ accountId: '91055000002', region: 'eu', apiDomain: 'https://www.zohoapis.eu', status: 'active' });
    expect(zoho.revoked).toEqual([old]);
    expect(await audits(ws, 'integration.reconnected')).toHaveLength(1);
    // The token held for the account before is never handed out for the new one.
    const now = await access(ws);
    expect(now).toMatchObject({ accountId: '91055000002', apiDomain: 'https://www.zohoapis.eu' });
  });

  it('restores a connection that needed reconnecting and removes the token it replaces', async () => {
    const ws = await workspace('zo-restore');
    const org = zohoOrg('91055000003');
    await connect(ws, org);
    const old = await storedToken(ws);
    await adminDb.integrationConnection.update({ where: { id: (await rowOf(ws))!.id }, data: { status: 'needs_reconnect' } });
    await connect(ws, org);
    expect((await rowOf(ws))!.status).toBe('active');
    expect(await storedToken(ws)).not.toBe(old);
    expect(zoho.revoked).toEqual([old]);
    expect(zoho.honours(await storedToken(ws))).toBe(true);
  });
});

describe('an access token', () => {
  it('is handed out for an active connection, for the account’s own API address', async () => {
    const ws = await workspace('zo-access');
    await connect(ws, zohoOrg('92066000001', 'au'));
    const got = await access(ws);
    expect(got).toMatchObject({ workspaceId: ws.workspaceId, accountId: '92066000001', apiDomain: 'https://www.zohoapis.com.au' });
    expect(got.accessToken).toMatch(/^zaccess-/);
  });

  it('is asked of Zoho once and reused while it has time left', async () => {
    const ws = await workspace('zo-cache');
    await connect(ws, zohoOrg('92066000002'));
    const service = app.get(ZohoConnectionService);
    const first = await service.accessFor(ws.workspaceId);
    const again = await Promise.all(Array.from({ length: 12 }, () => service.accessFor(ws.workspaceId)));
    expect(new Set(again.map((a) => a.accessToken))).toEqual(new Set([first.accessToken]));
    expect(zoho.tokenRequests('refresh_token')).toBe(1);
  });

  it('is asked for once by callers that arrive together', async () => {
    const ws = await workspace('zo-flight');
    await connect(ws, zohoOrg('92066000003'));
    const service = app.get(ZohoConnectionService);
    const all = await Promise.all(Array.from({ length: 8 }, () => service.accessFor(ws.workspaceId)));
    expect(new Set(all.map((a) => a.accessToken)).size).toBe(1);
    expect(zoho.tokenRequests('refresh_token')).toBe(1);
  });

  it('is replaced once its hour is nearly over', async () => {
    const ws = await workspace('zo-expiry');
    await connect(ws, zohoOrg('92066000004'));
    const service = app.get(ZohoConnectionService);
    const first = await service.accessFor(ws.workspaceId);
    expect((await service.accessFor(ws.workspaceId, Date.now() + 54 * 60_000)).accessToken).toBe(first.accessToken);
    expect((await service.accessFor(ws.workspaceId, Date.now() + 56 * 60_000)).accessToken).not.toBe(first.accessToken);
    expect(zoho.tokenRequests('refresh_token')).toBe(2);
  });

  it('is never written to the database', async () => {
    const ws = await workspace('zo-atrest');
    await connect(ws, zohoOrg('92066000005'));
    const got = await access(ws);
    expect(JSON.stringify(await rowOf(ws))).not.toContain(got.accessToken);
  });

  it('marks the connection once when access was removed in Zoho, and says reconnect from then on', async () => {
    const ws = await workspace('zo-revoked');
    const org = zohoOrg('92066000006');
    await connect(ws, org);
    zoho.revokeEverythingFor(org);
    await expect(access(ws)).rejects.toMatchObject({ code: 'INTEGRATION_RECONNECT_REQUIRED' });
    await expect(access(ws)).rejects.toMatchObject({ code: 'INTEGRATION_RECONNECT_REQUIRED' });
    expect((await rowOf(ws))!.status).toBe('needs_reconnect');
    expect(await audits(ws, 'integration.reconnect_required')).toHaveLength(1);
    expect((await zohoItem(ws)).connection).toMatchObject({ status: 'needs_reconnect' });
    expect(zoho.tokenRequests('refresh_token')).toBe(1);
  });

  it('reads an outage or a throttle as that, never as a lost grant', async () => {
    const ws = await workspace('zo-outage');
    await connect(ws, zohoOrg('92066000007'));
    zoho.down.add('token');
    await expect(access(ws)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    zoho.down.clear();
    zoho.throttleRefresh = true;
    await expect(access(ws)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect((await rowOf(ws))!.status).toBe('active');
    expect((await access(ws)).accessToken).toMatch(/^zaccess-/);
  });

  it('reads a wrong client secret as our fault, never as a lost grant', async () => {
    const ws = await workspace('zo-secret');
    await connect(ws, zohoOrg('92066000008'));
    zoho.secret = 'rotated-at-zoho';
    await expect(access(ws)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect((await rowOf(ws))!.status).toBe('active');
  });

  it('is refused for a workspace with no connection', async () => {
    const ws = await workspace('zo-none');
    await expect(access(ws)).rejects.toMatchObject({ code: 'INTEGRATION_NOT_CONNECTED' });
  });
});

describe('disconnecting', () => {
  it('deletes our copy and the token at Zoho, and audits it', async () => {
    const ws = await workspace('zo-disconnect');
    await connect(ws, zohoOrg('93077000001', 'eu'));
    const token = await storedToken(ws);
    await access(ws);
    const res = await call('DELETE', '/integrations/zoho', await auth(ws.sub, ws.workspaceId));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ disconnected: true, revoked: true });
    expect(await rowOf(ws)).toBeNull();
    expect(zoho.honours(token)).toBe(false);
    const [entry] = await audits(ws, 'integration.disconnected');
    expect(entry!.metaJson).toMatchObject({ provider: 'zoho', revoked: true, region: 'eu' });
    expect(JSON.stringify(entry!.metaJson)).not.toContain(token);
    await expect(access(ws)).rejects.toMatchObject({ code: 'INTEGRATION_NOT_CONNECTED' });
  });

  it('deletes our copy even when Zoho cannot be told', async () => {
    const ws = await workspace('zo-disconnect-down');
    await connect(ws, zohoOrg('93077000002'));
    zoho.down.add('revoke');
    const res = await call('DELETE', '/integrations/zoho', await auth(ws.sub, ws.workspaceId));
    expect(res.body).toEqual({ disconnected: true, revoked: false });
    expect(await rowOf(ws)).toBeNull();
  });

  it('answers 409 when nothing is connected', async () => {
    const ws = await workspace('zo-disconnect-none');
    const res = await call('DELETE', '/integrations/zoho', await auth(ws.sub, ws.workspaceId));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'INTEGRATION_NOT_CONNECTED' });
  });

  it('is not refused by a plan or a flag the workspace has since lost', async () => {
    const ws = await workspace('zo-disconnect-plan');
    await connect(ws, zohoOrg('93077000003'));
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    await adminDb.tenantOverride.deleteMany({ where: { tenantId: ws.workspaceId } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    expect((await call('DELETE', '/integrations/zoho', await auth(ws.sub, ws.workspaceId))).status).toBe(200);
  });

  it('leaves a HubSpot connection of the same workspace alone', async () => {
    const ws = await workspace('zo-disconnect-hs');
    await connect(ws, zohoOrg('93077000004'));
    const hubspot = await adminDb.integrationConnection.create({
      data: { tenantId: ws.workspaceId, provider: 'hubspot', accountId: '4820', refreshTokenJson: { kept: true }, scopes: [], status: 'active' },
    });
    expect((await call('DELETE', '/integrations/zoho', await auth(ws.sub, ws.workspaceId))).status).toBe(200);
    expect(await adminDb.integrationConnection.findUnique({ where: { id: hubspot.id } })).toMatchObject({ provider: 'hubspot', status: 'active' });
  });
});

describe('what the database holds', () => {
  it('refuses a Zoho connection with no data centre', async () => {
    const ws = await workspace('zo-check');
    await expect(
      adminDb.integrationConnection.create({ data: { tenantId: ws.workspaceId, provider: 'zoho', accountId: '1', refreshTokenJson: {}, scopes: [] } }),
    ).rejects.toThrow();
  });
});

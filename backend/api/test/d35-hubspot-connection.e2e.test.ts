import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { HUBSPOT_SCOPES, type IntegrationsOverview, type PlanTier } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { IntegrationTokenCipher } from '../src/modules/crypto';
import { HubSpotConnectionService, HubSpotGateway } from '../src/modules/integrations';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';
import { type FakeHubSpotAccount, FakeHubSpot, hubAccount } from './hubspot-fixtures';

/*
 * ADR 0055, the connection: a workspace connects its HubSpot account, sees it, loses it when
 * HubSpot refuses the grant, and disconnects. HubSpot is the one thing substituted, at the
 * HTTP boundary: the real `HubSpotGateway` runs against `FakeHubSpot`.
 *
 * The exit check is the first describe: after the redirect back the workspace has an active
 * connection whose refresh token is not readable in the database.
 *
 * Needs Postgres, Redis and the seed (pnpm infra:up && pnpm db:deploy && pnpm db:seed).
 */

process.env.HUBSPOT_CLIENT_ID = 'test-hubspot-client';
process.env.HUBSPOT_CLIENT_SECRET = 'test-hubspot-secret';
process.env.HUBSPOT_REDIRECT_URI = 'https://api.test/integrations/hubspot/callback';
process.env.PORTAL_URL = 'https://app.test';

let h: D5Harness;
let app: NestFastifyApplication;
let hubspot: FakeHubSpot;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
});

beforeEach(() => {
  hubspot = new FakeHubSpot();
  (app.get(HubSpotGateway) as unknown as { fetch: FakeHubSpot['fetch'] }).fetch = hubspot.fetch;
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
  const res = await app.inject({ method: 'POST', url: '/integrations/hubspot/connect', headers: await auth(sub, ws.workspaceId) });
  expect(res.statusCode, res.body).toBe(200);
  const url = new URL((res.json() as { url: string }).url);
  const state = url.searchParams.get('state')!;
  const setCookie = String(res.headers['set-cookie'] ?? '');
  browser.set(state, setCookie.split(';')[0]!);
  return { state, url, setCookie };
}

/** HubSpot's redirect back, followed by the browser that started the attempt. `cookie: null` is another browser. */
async function comeBack(query: Record<string, string>, opts: { cookie?: string | null } = {}): Promise<{ status: number; outcome: string | null; location: string }> {
  const cookie = opts.cookie === undefined ? browser.get(query.state ?? '') : opts.cookie;
  const res = await app.inject({ method: 'GET', url: `/integrations/hubspot/callback?${new URLSearchParams(query).toString()}`, headers: cookie ? { cookie } : {} });
  const location = String(res.headers.location ?? '');
  return { status: res.statusCode, outcome: location ? new URL(location).searchParams.get('hubspot') : null, location };
}

async function connect(ws: TestWorkspace, who: FakeHubSpotAccount): Promise<void> {
  const { state } = await startConnect(ws);
  expect((await comeBack({ state, code: hubspot.codeFor(who) })).outcome).toBe('connected');
}

const rowOf = (ws: TestWorkspace) => adminDb.integrationConnection.findUnique({ where: { tenantId_provider: { tenantId: ws.workspaceId, provider: 'hubspot' } } });
const audits = (ws: TestWorkspace, action: string) => adminDb.auditLog.findMany({ where: { tenantId: ws.workspaceId, action } });
const storedToken = async (ws: TestWorkspace) => app.get(IntegrationTokenCipher).open(ws.workspaceId, 'hubspot', (await rowOf(ws))!.refreshTokenJson);

async function overview(ws: TestWorkspace, sub = ws.sub) {
  const res = await call('GET', '/integrations', await auth(sub, ws.workspaceId));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body as unknown as IntegrationsOverview).items.find((i) => i.provider === 'hubspot')!;
}

describe('connecting a HubSpot account (exit check)', () => {
  it('sends the owner to HubSpot asking for exactly the four permissions', async () => {
    const ws = await workspace('hs-url');
    const { url, state, setCookie } = await startConnect(ws);
    expect(`${url.origin}${url.pathname}`).toBe('https://app.hubspot.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('test-hubspot-client');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.test/integrations/hubspot/callback');
    expect(url.searchParams.get('scope')!.split(' ').sort()).toEqual([...HUBSPOT_SCOPES].sort());
    expect(state).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(setCookie).toMatch(/^hsc_[0-9a-f]{16}=/);
    expect(setCookie).toContain('Path=/integrations/hubspot/callback');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(await rowOf(ws)).toBeNull();
  });

  it('stores an active connection after the redirect back, with the refresh token encrypted at rest', async () => {
    const ws = await workspace('hs-ok');
    const acme = hubAccount(48200111);
    const { state } = await startConnect(ws);
    const back = await comeBack({ state, code: hubspot.codeFor(acme) });
    expect(back.status).toBe(302);
    expect(back.location).toBe('https://app.test/app/settings/?tab=integrations&app=hubspot&hubspot=connected');

    const row = (await rowOf(ws))!;
    expect(row).toMatchObject({ provider: 'hubspot', accountId: '48200111', accountName: 'hub-48200111.example', accountEmail: 'admin@hub-48200111.example', status: 'active', connectedBy: ws.userId });
    expect([...row.scopes].sort()).toEqual([...HUBSPOT_SCOPES].sort());
    const token = await storedToken(ws);
    expect(hubspot.honours(token)).toBe(true);
    expect(JSON.stringify(row.refreshTokenJson)).not.toContain(token);

    expect(await overview(ws)).toMatchObject({ available: true, connection: { status: 'active', account_id: '48200111', account_name: 'hub-48200111.example' } });
    const [entry] = await audits(ws, 'integration.connected');
    expect(entry).toMatchObject({ actorUserId: ws.userId, targetId: row.id });
    expect(JSON.stringify(entry!.metaJson)).not.toContain(token);
  });

  it('never puts a token or the client secret in a URL', async () => {
    const ws = await workspace('hs-urls');
    await connect(ws, hubAccount(48200112));
    expect(hubspot.requests.length).toBeGreaterThan(0);
    for (const request of hubspot.requests) {
      expect(request.url).not.toMatch(/access-|refresh-|code-|test-hubspot-secret/);
    }
  });

  it('still connects when HubSpot will not describe the account', async () => {
    const ws = await workspace('hs-no-introspect');
    hubspot.down.add('introspect');
    await connect(ws, hubAccount(48200113));
    expect(await rowOf(ws)).toMatchObject({ accountId: '48200113', accountName: null, accountEmail: null, status: 'active' });
  });
});

describe('an attempt that does not finish', () => {
  it('works once: the same redirect a second time is expired', async () => {
    const ws = await workspace('hs-once');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: hubspot.codeFor(hubAccount(48200120)) })).outcome).toBe('connected');
    expect((await comeBack({ state, code: hubspot.codeFor(hubAccount(48200121)) })).outcome).toBe('expired');
    expect((await rowOf(ws))!.accountId).toBe('48200120');
  });

  it('refuses a redirect that arrives in another browser, before HubSpot is asked anything', async () => {
    const ws = await workspace('hs-forwarded');
    const { state } = await startConnect(ws);
    const before = hubspot.requests.length;
    expect((await comeBack({ state, code: hubspot.codeFor(hubAccount(48200122)) }, { cookie: null })).outcome).toBe('expired');
    expect((await comeBack({ state: 'x'.repeat(43), code: 'c' })).outcome).toBe('expired');
    expect(hubspot.requests.length).toBe(before);
    expect(await rowOf(ws)).toBeNull();
  });

  it('reads a cancelled consent as denied and stores nothing', async () => {
    const ws = await workspace('hs-denied');
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, error: 'access_denied' })).outcome).toBe('denied');
    expect(await rowOf(ws)).toBeNull();
  });

  it('refuses a grant that lacks a permission and deletes its token at HubSpot', async () => {
    const ws = await workspace('hs-scopes');
    const partial = hubAccount(48200123, { scopes: ['oauth', 'crm.objects.contacts.read'] });
    const { state } = await startConnect(ws);
    expect((await comeBack({ state, code: hubspot.codeFor(partial) })).outcome).toBe('scopes_missing');
    expect(await rowOf(ws)).toBeNull();
    expect(hubspot.revoked).toHaveLength(1);
  });

  it('fails without storing anything when HubSpot cannot be reached or issues no refresh token', async () => {
    const ws = await workspace('hs-down');
    hubspot.down.add('token');
    let attempt = await startConnect(ws);
    expect((await comeBack({ state: attempt.state, code: hubspot.codeFor(hubAccount(48200124)) })).outcome).toBe('failed');
    hubspot.down.clear();
    hubspot.issueRefreshToken = false;
    attempt = await startConnect(ws);
    expect((await comeBack({ state: attempt.state, code: hubspot.codeFor(hubAccount(48200124)) })).outcome).toBe('failed');
    expect(await rowOf(ws)).toBeNull();
  });

  it('stores nothing for a member demoted while at HubSpot', async () => {
    const ws = await workspace('hs-demoted');
    const admin = await addMember(ws.workspaceId, 'hs-admin-demoted', 'admin');
    const { state } = await startConnect(ws, admin.sub);
    await adminDb.membership.updateMany({ where: { tenantId: ws.workspaceId, userId: admin.userId }, data: { role: 'viewer' } });
    expect((await comeBack({ state, code: hubspot.codeFor(hubAccount(48200125)) })).outcome).toBe('failed');
    expect(await rowOf(ws)).toBeNull();
    expect(hubspot.revoked).toHaveLength(1);
  });

  it('leaves a working connection untouched when a second attempt for the same account fails', async () => {
    const ws = await workspace('hs-keep');
    const acme = hubAccount(48200126);
    await connect(ws, acme);
    const kept = await storedToken(ws);
    const admin = await addMember(ws.workspaceId, 'hs-admin-keep', 'admin');
    const { state } = await startConnect(ws, admin.sub);
    await adminDb.membership.updateMany({ where: { tenantId: ws.workspaceId, userId: admin.userId }, data: { role: 'viewer' } });
    expect((await comeBack({ state, code: hubspot.codeFor(acme) })).outcome).toBe('failed');
    expect(hubspot.revoked).toHaveLength(0);
    expect(await storedToken(ws)).toBe(kept);
    expect(hubspot.honours(kept)).toBe(true);
  });
});

describe('connecting again', () => {
  it('replaces the account and deletes the old account’s token at HubSpot', async () => {
    const ws = await workspace('hs-replace');
    await connect(ws, hubAccount(48200130));
    const old = await storedToken(ws);
    await connect(ws, hubAccount(48200131));
    expect((await rowOf(ws))!.accountId).toBe('48200131');
    expect(hubspot.revoked).toEqual([old]);
    expect(await audits(ws, 'integration.reconnected')).toHaveLength(1);
    expect(await adminDb.integrationConnection.count({ where: { tenantId: ws.workspaceId } })).toBe(1);
  });

  it('restores a connection that needed reconnecting, without deleting a token of the same account', async () => {
    const ws = await workspace('hs-again');
    const acme = hubAccount(48200132);
    await connect(ws, acme);
    await adminDb.integrationConnection.updateMany({ where: { tenantId: ws.workspaceId }, data: { status: 'needs_reconnect' } });
    await connect(ws, acme);
    expect((await rowOf(ws))!.status).toBe('active');
    expect(hubspot.revoked).toHaveLength(0);
  });
});

describe('a fresh access token', () => {
  it('is handed out for an active connection', async () => {
    const ws = await workspace('hs-access');
    await connect(ws, hubAccount(48200140));
    const access = await app.get(HubSpotConnectionService).accessFor(ws.workspaceId);
    expect(access).toMatchObject({ workspaceId: ws.workspaceId, accountId: '48200140' });
    expect(access.accessToken).toMatch(/^access-/);
  });

  it('keeps the refresh token HubSpot answers when it is a new one', async () => {
    const ws = await workspace('hs-rotate');
    await connect(ws, hubAccount(48200141));
    const first = await storedToken(ws);
    hubspot.rotateOnRefresh = true;
    await app.get(HubSpotConnectionService).accessFor(ws.workspaceId);
    const second = await storedToken(ws);
    expect(second).not.toBe(first);
    expect(hubspot.honours(second)).toBe(true);
    await app.get(HubSpotConnectionService).accessFor(ws.workspaceId);
    expect((await rowOf(ws))!.status).toBe('active');
  });

  it('marks the connection once when the app was removed in HubSpot, and says reconnect from then on', async () => {
    const ws = await workspace('hs-removed');
    const acme = hubAccount(48200142);
    await connect(ws, acme);
    hubspot.uninstall(acme);
    const service = app.get(HubSpotConnectionService);
    await expect(service.accessFor(ws.workspaceId)).rejects.toMatchObject({ code: 'INTEGRATION_RECONNECT_REQUIRED' });
    await expect(service.accessFor(ws.workspaceId)).rejects.toMatchObject({ code: 'INTEGRATION_RECONNECT_REQUIRED' });
    expect((await rowOf(ws))!.status).toBe('needs_reconnect');
    expect(await audits(ws, 'integration.reconnect_required')).toHaveLength(1);
    expect((await overview(ws)).connection!.status).toBe('needs_reconnect');
  });

  it('reads an outage as an outage, never as a lost grant', async () => {
    const ws = await workspace('hs-outage');
    await connect(ws, hubAccount(48200143));
    hubspot.down.add('token');
    await expect(app.get(HubSpotConnectionService).accessFor(ws.workspaceId)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect((await rowOf(ws))!.status).toBe('active');
  });

  it('is refused for a workspace with no connection', async () => {
    const ws = await workspace('hs-none');
    await expect(app.get(HubSpotConnectionService).accessFor(ws.workspaceId)).rejects.toMatchObject({ code: 'INTEGRATION_NOT_CONNECTED' });
  });
});

describe('disconnecting', () => {
  it('deletes our copy and the token at HubSpot, and audits it', async () => {
    const ws = await workspace('hs-off');
    await connect(ws, hubAccount(48200150));
    const token = await storedToken(ws);
    const res = await call('DELETE', '/integrations/hubspot', await auth(ws.sub, ws.workspaceId));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ disconnected: true, revoked: true });
    expect(await rowOf(ws)).toBeNull();
    expect(hubspot.honours(token)).toBe(false);
    expect(await audits(ws, 'integration.disconnected')).toHaveLength(1);
    expect((await overview(ws)).connection).toBeNull();
  });

  it('deletes our copy even when HubSpot cannot be told', async () => {
    const ws = await workspace('hs-off-down');
    await connect(ws, hubAccount(48200151));
    hubspot.down.add('revoke');
    const res = await call('DELETE', '/integrations/hubspot', await auth(ws.sub, ws.workspaceId));
    expect(res.body).toEqual({ disconnected: true, revoked: false });
    expect(await rowOf(ws)).toBeNull();
  });

  it('answers 409 when nothing is connected', async () => {
    const ws = await workspace('hs-off-none');
    const res = await call('DELETE', '/integrations/hubspot', await auth(ws.sub, ws.workspaceId));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INTEGRATION_NOT_CONNECTED');
  });

  it('is not refused by a plan or a flag the workspace has since lost', async () => {
    const ws = await workspace('hs-off-downgraded');
    await connect(ws, hubAccount(48200152));
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    expect((await call('DELETE', '/integrations/hubspot', await auth(ws.sub, ws.workspaceId))).status).toBe(200);
  });
});

describe('who may connect', () => {
  it('refuses a plan without integrations and a workspace without Leads, before anything is stored', async () => {
    const starter = await workspace('hs-starter', { planTier: 'starter' });
    const noPlan = await call('POST', '/integrations/hubspot/connect', await auth(starter.sub, starter.workspaceId));
    expect(noPlan.status).toBe(403);
    expect(noPlan.body.code).toBe('INTEGRATION_NOT_IN_PLAN');

    const noLeads = await workspace('hs-no-leads', { leads: false });
    const off = await call('POST', '/integrations/hubspot/connect', await auth(noLeads.sub, noLeads.workspaceId));
    expect(off.status).toBe(403);
    expect(off.body.code).toBe('LEADS_DISABLED');
  });

  it('is owner and admin only', async () => {
    const ws = await workspace('hs-roles');
    for (const role of ['editor', 'viewer'] as const) {
      const member = await addMember(ws.workspaceId, `hs-${role}`, role);
      const headers = await auth(member.sub, ws.workspaceId);
      expect((await call('GET', '/integrations', headers)).status).toBe(403);
      expect((await call('POST', '/integrations/hubspot/connect', headers)).status).toBe(403);
      expect((await call('DELETE', '/integrations/hubspot', headers)).status).toBe(403);
    }
    const admin = await addMember(ws.workspaceId, 'hs-admin', 'admin');
    expect((await call('POST', '/integrations/hubspot/connect', await auth(admin.sub, ws.workspaceId))).status).toBe(200);
  });

  it('needs a token on every route but the callback', async () => {
    for (const [method, path] of [['GET', '/integrations'], ['POST', '/integrations/hubspot/connect'], ['DELETE', '/integrations/hubspot']] as const) {
      expect((await call(method, path, {})).status).toBe(401);
    }
  });

  it('keeps one workspace’s connection out of another’s reach', async () => {
    const a = await workspace('hs-a');
    const b = await workspace('hs-b');
    await connect(a, hubAccount(48200160));
    expect((await overview(b)).connection).toBeNull();
    expect((await call('DELETE', '/integrations/hubspot', await auth(b.sub, b.workspaceId))).status).toBe(409);
    expect((await rowOf(a))!.status).toBe('active');
  });

  it('tells the catalogue that a connect flow exists', async () => {
    const ws = await workspace('hs-catalogue');
    const res = await call('GET', '/automations', await auth(ws.sub, ws.workspaceId));
    expect(res.body.connect_available).toBe(true);
  });
});

import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type FunnelResponse, type HubSpotImportStatus, ZOHO_IMPORT_SCOPE, ZOHO_SCOPES } from '@portal/schemas';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { IntegrationDeliveryService, ZohoGateway } from '../src/modules/integrations';
import { ZohoImportService } from '../src/modules/integrations/zoho-import.service';
import { type D5Harness, type TestWorkspace, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';
import { type FakeLead, type FakeZohoOrg, FakeZoho, zohoOrg } from './zoho-fixtures';

/*
 * ADR 0056, inbound: the leads of one view of Zoho CRM's Leads module are brought in as leads
 * of one funnel. Zoho is the one thing substituted, at the HTTP boundary: the real
 * `ZohoGateway` runs against `FakeZoho`. The job's work is called directly, as the worker would.
 *
 * The exit check is the first describe: a view's leads become leads with no consent, each
 * linked to its Zoho lead, and a second run brings in nobody twice.
 *
 * Needs Postgres, Redis and the seed (pnpm infra:up && pnpm db:deploy && pnpm db:seed).
 */

process.env.ZOHO_CLIENT_ID = 'test-zoho-client';
process.env.ZOHO_CLIENT_SECRET = 'test-zoho-secret';
process.env.ZOHO_REDIRECT_URI = 'https://api.test/integrations/zoho/callback';
process.env.PORTAL_URL = 'https://app.test';

const CREATED = 'lead_created_zoho_lead';

let h: D5Harness;
let app: NestFastifyApplication;
let zoho: FakeZoho;
let imports: ZohoImportService;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let orgNo = 77200000;
let phoneNo = 0;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  imports = app.get(ZohoImportService);
  (imports as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => undefined;
});

beforeEach(() => {
  zoho = new FakeZoho();
  (app.get(ZohoGateway) as unknown as { fetch: FakeZoho['fetch'] }).fetch = zoho.fetch;
});

afterEach(() => {
  vi.restoreAllMocks();
  (app.get(ZohoGateway) as unknown as { pagedByNumber: number }).pagedByNumber = 2_000;
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

const as = (ws: TestWorkspace) => auth(ws.sub, ws.workspaceId);
/** A real Toronto number nobody else in the run has. */
const phone = () => `+1416555${String(2000 + ++phoneNo).slice(-4)}`;

async function connect(ws: TestWorkspace, org: FakeZohoOrg): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/integrations/zoho/connect', headers: await as(ws) });
  expect(res.statusCode, res.body).toBe(200);
  const state = new URL((res.json() as { url: string }).url).searchParams.get('state')!;
  const cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  const back = await app.inject({ method: 'GET', url: `/integrations/zoho/callback?${new URLSearchParams({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) }).toString()}`, headers: { cookie } });
  expect(String(back.headers.location)).toContain('zoho=connected');
}

/** A Canadian workspace with Leads, a plan with integrations and a connected Zoho account. No automation is on unless asked for. */
async function workspace(label: string, opts: { connect?: boolean; automations?: string[] } = {}): Promise<{ ws: TestWorkspace; org: FakeZohoOrg; funnel: FunnelResponse }> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'growth', country: 'CA' } });
  await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  const org = zohoOrg(String(++orgNo));
  if (opts.connect !== false) await connect(ws, org);
  for (const id of opts.automations ?? []) expect((await call('PUT', `/automations/${id}`, await as(ws), { enabled: true })).status).toBe(200);
  const funnels = await call('GET', '/funnels', await as(ws));
  return { ws, org, funnel: (funnels.body.funnels as FunnelResponse[])[0]! };
}

const theirs = (org: FakeZohoOrg, fields: Record<string, string>): FakeLead => zoho.seedLead(org, { Last_Name: 'Lead', ...fields });

async function start(ws: TestWorkspace, viewId: string, funnelId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return call('POST', '/integrations/zoho/import', await as(ws), { view_id: viewId, funnel_id: funnelId });
}

async function status(ws: TestWorkspace): Promise<HubSpotImportStatus> {
  const res = await call('GET', '/integrations/zoho/import', await as(ws));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as unknown as HubSpotImportStatus;
}

/** Starts a run and carries it out, as the worker would. */
async function bringIn(ws: TestWorkspace, viewId: string, funnelId: string, lastTry = false): Promise<HubSpotImportStatus> {
  const started = await start(ws, viewId, funnelId);
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const run = (started.body as unknown as HubSpotImportStatus).run!;
  expect(run.status).toBe('running');
  await imports.run(ws.workspaceId, run.id, lastTry);
  return status(ws);
}

const leadsOf = (ws: TestWorkspace) => adminDb.lead.findMany({ where: { tenantId: ws.workspaceId, deletedAt: null }, include: { contact: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const linksOf = (ws: TestWorkspace) => adminDb.integrationLink.findMany({ where: { tenantId: ws.workspaceId, provider: 'zoho' } });
const NONE = { read: 0, created: 0, existing: 0, updated: 0, no_phone: 0, invalid_phone: 0, gone: 0 };
const writesToZoho = () => zoho.crmRequests().filter((r) => r.method !== 'GET');

describe('exit check: the leads of a Zoho view become leads', () => {
  it('makes a lead per Zoho lead at the first stage, with no consent, linked to it, and writes nothing to Zoho', async () => {
    const { ws, org, funnel } = await workspace('zoi-exit');
    const maria = theirs(org, { First_Name: 'Maria', Last_Name: 'de la Cruz', Email: 'Maria@Example.com', Phone: '+14165550301' });
    // No country code: read as a number of the workspace's country.
    const omar = theirs(org, { First_Name: 'Omar', Last_Name: 'Haddad', Phone: '(647) 555-0302' });
    // Only a mobile number.
    const lena = theirs(org, { Last_Name: 'Okafor', Mobile: '+14165550303' });
    const view = zoho.addView(org, 'Web sign-ups');
    const writesBefore = writesToZoho().length;

    const done = await bringIn(ws, view, funnel.id);
    expect(done.run).toMatchObject({ status: 'done', stopped: null, failure: null, list: { id: view, name: 'Web sign-ups', size: null }, funnel: { id: funnel.id } });
    expect(done.run!.counts).toEqual({ ...NONE, read: 3, created: 3 });

    const leads = await leadsOf(ws);
    expect(leads.map((l) => l.contact.phoneE164).sort()).toEqual(['+14165550301', '+14165550303', '+16475550302']);
    for (const lead of leads) {
      expect(lead).toMatchObject({ source: 'zoho', consentSource: 'none', consentAt: null, funnelId: funnel.id, stageId: funnel.stages[0]!.id, status: 'open' });
    }
    expect(leads.find((l) => l.contact.phoneE164 === '+14165550301')!.contact).toMatchObject({ firstName: 'Maria', lastName: 'de la Cruz', email: 'maria@example.com' });
    expect((await linksOf(ws)).map((l) => l.externalId).sort()).toEqual([maria.id, omar.id, lena.id].sort());
    expect(await adminDb.consentRecord.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
    expect(await adminDb.callQueue.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
    expect(writesToZoho()).toHaveLength(writesBefore);
    expect(await adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action: { in: ['integration.import_started', 'integration.import_finished'] } } })).toBe(2);
  });

  it('brings nobody in twice: a second run finds them all', async () => {
    const { ws, org, funnel } = await workspace('zoi-twice');
    for (let i = 0; i < 3; i += 1) theirs(org, { Phone: phone() });
    const view = zoho.addView(org, 'All');
    await bringIn(ws, view, funnel.id);
    const again = await bringIn(ws, view, funnel.id);
    expect(again.run!.counts).toEqual({ ...NONE, read: 3, existing: 3 });
    expect(await leadsOf(ws)).toHaveLength(3);
  });
});

describe('who is brought in', () => {
  it('only the leads of the chosen view, and never a converted one', async () => {
    const { ws, org, funnel } = await workspace('zoi-view');
    const inView = [theirs(org, { Phone: phone() }), theirs(org, { Phone: phone() })];
    theirs(org, { Phone: phone() });
    const converted = theirs(org, { Phone: phone() });
    zoho.convertLead(converted.id);
    const view = zoho.addView(org, 'Two of them', [...inView.map((l) => l.id), converted.id]);
    const done = await bringIn(ws, view, funnel.id);
    expect(done.run!.counts).toEqual({ ...NONE, read: 2, created: 2 });
  });

  it('skips a lead with no phone or a number that is not one, and counts each', async () => {
    const { ws, org, funnel } = await workspace('zoi-phones');
    theirs(org, { Email: 'nophone@example.com' });
    theirs(org, { Phone: '12' });
    theirs(org, { Phone: phone() });
    const done = await bringIn(ws, zoho.addView(org, 'Mixed'), funnel.id);
    expect(done.run!.counts).toEqual({ ...NONE, read: 3, created: 1, no_phone: 1, invalid_phone: 1 });
    expect(await leadsOf(ws)).toHaveLength(1);
  });

  it('leaves a person who already has a lead as they are, fills only an empty name or email, and links them', async () => {
    const { ws, org, funnel } = await workspace('zoi-existing');
    const number = phone();
    const made = await call('POST', '/leads', await as(ws), { phone: number, full_name: 'Typed Here' });
    expect(made.status).toBe(201);
    const held = theirs(org, { First_Name: 'From', Last_Name: 'Zoho', Email: 'held@example.com', Phone: number });
    const done = await bringIn(ws, zoho.addView(org, 'One'), funnel.id);
    expect(done.run!.counts).toEqual({ ...NONE, read: 1, existing: 1, updated: 1 });
    const [lead] = await leadsOf(ws);
    expect(lead!.contact).toMatchObject({ firstName: 'Typed', lastName: 'Here', email: 'held@example.com' });
    expect(lead!.source).not.toBe('zoho');
    expect((await linksOf(ws))[0]).toMatchObject({ leadId: lead!.id, externalId: held.id });
  });

  it('reads a long view a page at a time and keeps its place', async () => {
    const { ws, org, funnel } = await workspace('zoi-pages');
    for (let i = 0; i < 120; i += 1) theirs(org, { Phone: phone() });
    const done = await bringIn(ws, zoho.addView(org, 'Long'), funnel.id);
    expect(done.run!.counts).toEqual({ ...NONE, read: 120, created: 120 });
    expect(zoho.crmRequests().filter((r) => r.url.includes('/Leads?')).length).toBe(3);
  });

  it('goes on by Zoho’s page token past the records it pages by number, and stops where Zoho gives none', async () => {
    const withTokens = await workspace('zoi-token');
    zoho.pagedByNumber = 100;
    (app.get(ZohoGateway) as unknown as { pagedByNumber: number }).pagedByNumber = 100;
    for (let i = 0; i < 160; i += 1) theirs(withTokens.org, { Phone: phone() });
    const done = await bringIn(withTokens.ws, zoho.addView(withTokens.org, 'Past the limit'), withTokens.funnel.id);
    expect(done.run).toMatchObject({ status: 'done', stopped: null });
    expect(done.run!.counts).toEqual({ ...NONE, read: 160, created: 160 });
    expect(zoho.crmRequests().some((r) => r.url.includes('page_token='))).toBe(true);

    const without = await workspace('zoi-no-token');
    zoho.noPageTokens = true;
    for (let i = 0; i < 160; i += 1) theirs(without.org, { Phone: phone() });
    const capped = await bringIn(without.ws, zoho.addView(without.org, 'Capped'), without.funnel.id);
    expect(capped.run).toMatchObject({ status: 'done', stopped: 'max_read' });
    expect(capped.run!.counts).toEqual({ ...NONE, read: 100, created: 100 });
  });
});

describe('the views and what stops a run', () => {
  it('lists the views of the Leads module', async () => {
    const { ws, org } = await workspace('zoi-views');
    const a = zoho.addView(org, 'Today’s Leads');
    const b = zoho.addView(org, 'My Leads');
    const res = await call('GET', '/integrations/zoho/views', await as(ws));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ items: [{ id: a, name: 'Today’s Leads' }, { id: b, name: 'My Leads' }] });
  });

  it('refuses a view that is not there, an unknown or archived funnel, and a malformed id', async () => {
    const { ws, org, funnel } = await workspace('zoi-refuse');
    const view = zoho.addView(org, 'Real');
    expect((await start(ws, '70000000000999', funnel.id)).body).toMatchObject({ code: 'VALIDATION_FAILED', fields: [{ field: 'view_id' }] });
    expect((await start(ws, 'abc', funnel.id)).status).toBe(422);
    expect((await start(ws, view, '00000000-0000-4000-8000-000000000000')).body).toMatchObject({ code: 'VALIDATION_FAILED', fields: [{ field: 'funnel_id' }] });
    expect(await adminDb.integrationImport.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });

  it('asks an account connected before the permission to connect again', async () => {
    const { ws, org, funnel } = await workspace('zoi-permission');
    await adminDb.integrationConnection.updateMany({ where: { tenantId: ws.workspaceId, provider: 'zoho' }, data: { scopes: ZOHO_SCOPES.filter((s) => s !== ZOHO_IMPORT_SCOPE) } });
    expect((await status(ws)).block).toBe('permission_missing');
    expect((await call('GET', '/integrations/zoho/views', await as(ws))).body).toMatchObject({ code: 'INTEGRATION_PERMISSION_MISSING' });
    expect((await start(ws, zoho.addView(org, 'Any'), funnel.id)).body).toMatchObject({ code: 'INTEGRATION_PERMISSION_MISSING' });
  });

  it('says not connected without a connection, and refuses a plan without integrations and a workspace without Leads', async () => {
    const none = await workspace('zoi-none', { connect: false });
    expect((await status(none.ws)).block).toBe('not_connected');
    expect((await start(none.ws, '70000000000001', none.funnel.id)).body).toMatchObject({ code: 'INTEGRATION_NOT_CONNECTED' });

    const starter = await workspace('zoi-starter');
    await adminDb.tenant.update({ where: { id: starter.ws.workspaceId }, data: { planTier: 'starter' } });
    await app.get(PlatformConfigService).invalidateWorkspace(starter.ws.workspaceId);
    expect((await start(starter.ws, zoho.addView(starter.org, 'Any'), starter.funnel.id)).body).toMatchObject({ code: 'INTEGRATION_NOT_IN_PLAN' });
  });

  it('runs one at a time', async () => {
    const { ws, org, funnel } = await workspace('zoi-one');
    theirs(org, { Phone: phone() });
    const view = zoho.addView(org, 'One');
    expect((await start(ws, view, funnel.id)).status).toBe(200);
    expect((await start(ws, view, funnel.id)).body).toMatchObject({ code: 'IMPORT_IN_PROGRESS' });
    expect(await adminDb.integrationImport.count({ where: { tenantId: ws.workspaceId, provider: 'zoho' } })).toBe(1);
  });

  it('ends as failed when the view is deleted mid-way, keeping what it brought in', async () => {
    const { ws, org, funnel } = await workspace('zoi-gone');
    for (let i = 0; i < 60; i += 1) theirs(org, { Phone: phone() });
    const view = zoho.addView(org, 'Going');
    const started = await start(ws, view, funnel.id);
    const run = (started.body as unknown as HubSpotImportStatus).run!;
    zoho.removeView(org, view);
    expect(await imports.run(ws.workspaceId, run.id)).toBe('failed');
    expect((await status(ws)).run).toMatchObject({ status: 'failed', failure: 'list_gone' });
  });

  it('throws an answer Zoho did not give for the queue to retry, carries on from its place, and closes on the last try', async () => {
    const { ws, org, funnel } = await workspace('zoi-retry');
    for (let i = 0; i < 80; i += 1) theirs(org, { Phone: phone() });
    const view = zoho.addView(org, 'Flaky');
    const started = await start(ws, view, funnel.id);
    const run = (started.body as unknown as HubSpotImportStatus).run!;
    const real = zoho.fetch;
    let leadsReads = 0;
    (app.get(ZohoGateway) as unknown as { fetch: FakeZoho['fetch'] }).fetch = (async (input: Parameters<FakeZoho['fetch']>[0], init?: Parameters<FakeZoho['fetch']>[1]) => {
      if (String(input).includes('/Leads?') && ++leadsReads === 2) return new Response(JSON.stringify({ code: 'INTERNAL_ERROR', status: 'error', details: {}, message: 'x' }), { status: 500, headers: { 'content-type': 'application/json' } });
      return real(input, init);
    }) as FakeZoho['fetch'];
    await expect(imports.run(ws.workspaceId, run.id)).rejects.toThrow();
    expect((await status(ws)).run).toMatchObject({ status: 'running', counts: { read: 50, created: 50 } });
    expect(await imports.run(ws.workspaceId, run.id)).toBe('finished');
    expect((await status(ws)).run!.counts).toEqual({ ...NONE, read: 80, created: 80 });
    expect(await leadsOf(ws)).toHaveLength(80);

    const last = await workspace('zoi-last');
    theirs(last.org, { Phone: phone() });
    const begun = await start(last.ws, zoho.addView(last.org, 'Down'), last.funnel.id);
    zoho.failCrm = { status: 500, times: 10 };
    expect(await imports.run(last.ws.workspaceId, (begun.body as unknown as HubSpotImportStatus).run!.id, true)).toBe('failed');
    expect((await status(last.ws)).run).toMatchObject({ status: 'failed', failure: 'unreachable' });
  });

  it('stops at the plan’s room for leads and says so', async () => {
    const { ws, org, funnel } = await workspace('zoi-room');
    const config = app.get(PlatformConfigService);
    const real = await config.leadLimitsFor(ws.workspaceId);
    vi.spyOn(config, 'leadLimitsFor').mockResolvedValue({ ...real, max_leads: 2 });
    for (let i = 0; i < 4; i += 1) theirs(org, { Phone: phone() });
    const done = await bringIn(ws, zoho.addView(org, 'Too many'), funnel.id);
    expect(done.run).toMatchObject({ status: 'done', stopped: 'plan_limit', counts: { ...NONE, read: 2, created: 2 } });
  });
});

describe('with the "new lead" automation on', () => {
  it('sends an imported lead back to its own Zoho lead and makes no second one', async () => {
    const { ws, org, funnel } = await workspace('zoi-sendback', { automations: [CREATED] });
    const held = theirs(org, { First_Name: 'Ana', Last_Name: 'Silva', Phone: phone() });
    await bringIn(ws, zoho.addView(org, 'One'), funnel.id);
    const [lead] = await leadsOf(ws);
    const [row] = await adminDb.integrationDelivery.findMany({ where: { tenantId: ws.workspaceId, provider: 'zoho' } });
    expect(row).toMatchObject({ status: 'pending', event: 'lead.created', leadId: lead!.id });
    await app.get(IntegrationDeliveryService).sendForLead(ws.workspaceId, lead!.id, new Date(Date.now() + 60_000));
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect(zoho.leadsOf(org)[0]).toMatchObject({ id: held.id });
    expect(zoho.leadsOf(org)[0]!.fields.Oraly_Stage).toBe(funnel.stages[0]!.name);
    // The business's own details in Zoho are as they were.
    expect(zoho.leadsOf(org)[0]!.fields).toMatchObject({ First_Name: 'Ana', Last_Name: 'Silva' });
  });
});

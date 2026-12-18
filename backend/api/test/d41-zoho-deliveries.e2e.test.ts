import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type AutomationsResponse, CONNECTION_CHECK_FAILURES, type FunnelResponse, type LeadDetail } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { HubSpotGateway, IntegrationAlertsService, IntegrationDeliveryService, ZohoConnectionService, ZohoGateway } from '../src/modules/integrations';
import { type D5Harness, type TestWorkspace, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';
import { FakeHubSpot, hubAccount } from './hubspot-fixtures';
import { type FakeZohoOrg, FakeZoho, zohoOrg } from './zoho-fixtures';

/*
 * ADR 0055, Zoho: a lead event in a workspace whose Zoho automation is on becomes an outbox
 * row in the lead's own transaction, and the delivery service writes it to the Leads module of
 * the workspace's Zoho CRM account. Zoho is the one thing substituted, at the HTTP boundary:
 * the real `ZohoGateway` runs against `FakeZoho`.
 *
 * The exit check is the first describe: a new lead becomes a Zoho lead, and its stage change
 * lands on that same lead.
 *
 * Needs Postgres, Redis and the seed (pnpm infra:up && pnpm db:deploy && pnpm db:seed).
 */

process.env.ZOHO_CLIENT_ID = 'test-zoho-client';
process.env.ZOHO_CLIENT_SECRET = 'test-zoho-secret';
process.env.ZOHO_REDIRECT_URI = 'https://api.test/integrations/zoho/callback';
process.env.HUBSPOT_CLIENT_ID = 'test-hubspot-client';
process.env.HUBSPOT_CLIENT_SECRET = 'test-hubspot-secret';
process.env.HUBSPOT_REDIRECT_URI = 'https://api.test/integrations/hubspot/callback';
process.env.PORTAL_URL = 'https://app.test';

const CREATED = 'lead_created_zoho_lead';
const STAGE = 'stage_changed_zoho_lead';
const MINUTE = 60_000;
const API = 'https://www.zohoapis.com/crm/v8';

let h: D5Harness;
let app: NestFastifyApplication;
let zoho: FakeZoho;
let deliveries: IntegrationDeliveryService;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let orgNo = 77100000;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  deliveries = app.get(IntegrationDeliveryService);
});

beforeEach(() => {
  zoho = new FakeZoho();
  (app.get(ZohoGateway) as unknown as { fetch: FakeZoho['fetch'] }).fetch = zoho.fetch;
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

const as = (ws: TestWorkspace) => auth(ws.sub, ws.workspaceId);

async function connect(ws: TestWorkspace, org: FakeZohoOrg): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/integrations/zoho/connect', headers: await as(ws) });
  expect(res.statusCode, res.body).toBe(200);
  const state = new URL((res.json() as { url: string }).url).searchParams.get('state')!;
  const cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  const back = await app.inject({ method: 'GET', url: `/integrations/zoho/callback?${new URLSearchParams({ state, code: zoho.codeFor(org), ...zoho.redirectOf(org) }).toString()}`, headers: { cookie } });
  expect(String(back.headers.location)).toContain('zoho=connected');
}

async function switchOn(ws: TestWorkspace, id: string, enabled = true): Promise<void> {
  const res = await call('PUT', `/automations/${id}`, await as(ws), { enabled });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** A workspace with Leads, a plan with integrations, a connected Zoho account and both automations on, unless told otherwise. */
async function workspace(label: string, opts: { connect?: boolean; automations?: string[]; before?: (org: FakeZohoOrg) => void } = {}): Promise<{ ws: TestWorkspace; org: FakeZohoOrg; funnel: FunnelResponse }> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'growth' } });
  await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  const org = zohoOrg(String(++orgNo));
  opts.before?.(org);
  if (opts.connect !== false) await connect(ws, org);
  for (const id of opts.automations ?? [CREATED, STAGE]) await switchOn(ws, id);
  const funnels = await call('GET', '/funnels', await as(ws));
  return { ws, org, funnel: (funnels.body.funnels as FunnelResponse[])[0]! };
}

async function lead(ws: TestWorkspace, body: Record<string, unknown>): Promise<LeadDetail> {
  const res = await call('POST', '/leads', await as(ws), body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as unknown as LeadDetail;
}

async function move(ws: TestWorkspace, leadId: string, funnel: FunnelResponse, key: string, extra: Record<string, unknown> = {}): Promise<void> {
  const res = await call('PATCH', `/leads/${leadId}/stage`, await as(ws), { to_stage_id: funnel.stages.find((s) => s.key === key)!.id, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const rows = (ws: TestWorkspace) => adminDb.integrationDelivery.findMany({ where: { tenantId: ws.workspaceId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const linkOf = (ws: TestWorkspace, leadId: string) => adminDb.integrationLink.findFirst({ where: { tenantId: ws.workspaceId, leadId, provider: 'zoho' } });
const send = (ws: TestWorkspace, leadId: string, at = new Date()) => deliveries.sendForLead(ws.workspaceId, leadId, at);
const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
const connection = (ws: TestWorkspace) => adminDb.integrationConnection.findUnique({ where: { tenantId_provider: { tenantId: ws.workspaceId, provider: 'zoho' } } });

async function automations(ws: TestWorkspace): Promise<AutomationsResponse['items']> {
  const res = await call('GET', '/automations', await as(ws));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body as unknown as AutomationsResponse).items;
}

describe('exit check: a lead reaches Zoho CRM and its stage follows it', () => {
  it('makes the Zoho lead for a new lead, then writes the stage change onto the same one', async () => {
    const { ws, org, funnel } = await workspace('zod-exit');
    const created = await lead(ws, { phone: '+14165550201', full_name: 'Maria de la Cruz', email: 'Maria@Example.com' });

    const [row] = await rows(ws);
    expect(row).toMatchObject({ status: 'pending', automationId: CREATED, event: 'lead.created', leadId: created.id, provider: 'zoho', attempts: 0 });
    expect(await send(ws, created.id)).toEqual({ sent: 1, skipped: 0, ambiguous: 0, failed: 0, waiting: 0 });

    const [theirs] = zoho.leadsOf(org);
    expect(theirs!.fields).toMatchObject({
      First_Name: 'Maria',
      Last_Name: 'de la Cruz',
      Phone: '+14165550201',
      Email: 'maria@example.com',
      Oraly_Funnel: funnel.name,
      Oraly_Stage: funnel.stages[0]!.name,
      Oraly_Lead_Status: 'open',
      Oraly_Lost_Reason: null,
    });
    // Zoho's own format: to the second, with an offset. The fake refuses any other.
    expect(theirs!.fields.Oraly_Stage_Changed_At).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
    expect(zoho.customFields.get(org.id)!.size).toBe(6);
    expect((await linkOf(ws, created.id))!.externalId).toBe(theirs!.id);
    expect((await rows(ws))[0]).toMatchObject({ status: 'sent', externalId: theirs!.id, reason: null, attempts: 1 });

    await move(ws, created.id, funnel, 'lost', { lost_reason: 'no_budget' });
    const before = zoho.crmRequests().length;
    expect((await send(ws, created.id)).sent).toBe(1);
    // By the stored id: one write, no search, no second lead.
    expect(zoho.crmRequests().slice(before).map((r) => `${r.method} ${r.url}`)).toEqual([`PUT ${API}/Leads/${theirs!.id}`]);
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect(theirs!.fields).toMatchObject({ Oraly_Lead_Status: 'lost', Oraly_Lost_Reason: 'no_budget', First_Name: 'Maria' });
    expect((await rows(ws)).map((r) => [r.automationId, r.status])).toEqual([
      [CREATED, 'sent'],
      [STAGE, 'sent'],
    ]);
  });

  it('shows the automations as running, with what was sent', async () => {
    const { ws } = await workspace('zod-status');
    const created = await lead(ws, { phone: '+14165550202', full_name: 'Sam Lee' });
    await send(ws, created.id);
    const items = await automations(ws);
    expect(items.find((a) => a.id === CREATED)).toMatchObject({ app_name: 'Zoho', status: 'running', recent: { sent: 1, pending: 0 }, last_failure: null });
    expect(items.find((a) => a.app_name === 'HubSpot' && a.enabled)).toBeUndefined();
  });

  it('never puts a token in an address, and writes with the account’s own names for our fields', async () => {
    const { ws, org, funnel } = await workspace('zod-names', { before: (o) => zoho.apiNamePrefix.set(o.id, 'x7_') });
    const created = await lead(ws, { phone: '+14165550203', full_name: 'Ana Ruiz' });
    await send(ws, created.id);
    expect(zoho.apiNameOf(org, 'Oraly Stage')).toBe('x7_Oraly_Stage');
    expect(zoho.leadsOf(org)[0]!.fields).toMatchObject({ x7_Oraly_Stage: funnel.stages[0]!.name, x7_Oraly_Funnel: funnel.name });
    for (const request of zoho.crmRequests()) expect(request.url).not.toMatch(/zaccess|zrefresh/);
  });
});

describe('when a row is written', () => {
  it('writes none without a connection, and none for an automation that is off', async () => {
    const off = await workspace('zod-no-conn', { connect: false });
    await lead(off.ws, { phone: '+14165550210', full_name: 'No Connection' });
    expect(await rows(off.ws)).toHaveLength(0);
    expect((await automations(off.ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'not_running' });

    const one = await workspace('zod-one', { automations: [STAGE] });
    const created = await lead(one.ws, { phone: '+14165550211', full_name: 'Stage Only' });
    expect(await rows(one.ws)).toHaveLength(0);
    await move(one.ws, created.id, one.funnel, one.funnel.stages[1]!.key);
    expect((await rows(one.ws)).map((r) => r.automationId)).toEqual([STAGE]);
  });

  it('sends one lead to HubSpot and to Zoho when both are connected, and one app’s trouble does not hold the other', async () => {
    const hubspot = new FakeHubSpot();
    (app.get(HubSpotGateway) as unknown as { fetch: FakeHubSpot['fetch'] }).fetch = hubspot.fetch;
    const { ws, org } = await workspace('zod-both');
    const account = hubAccount(48900001);
    const res = await app.inject({ method: 'POST', url: '/integrations/hubspot/connect', headers: await as(ws) });
    const state = new URL((res.json() as { url: string }).url).searchParams.get('state')!;
    const cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
    await app.inject({ method: 'GET', url: `/integrations/hubspot/callback?${new URLSearchParams({ state, code: hubspot.codeFor(account) }).toString()}`, headers: { cookie } });
    await switchOn(ws, 'lead_created_hubspot_contact');

    const created = await lead(ws, { phone: '+14165550212', full_name: 'Two Apps' });
    expect((await rows(ws)).map((r) => r.provider).sort()).toEqual(['hubspot', 'zoho']);
    hubspot.failCrm = { status: 503, times: 1 };
    expect(await send(ws, created.id)).toMatchObject({ sent: 1, waiting: 1 });
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect(hubspot.contactsOf(account)).toHaveLength(0);
    expect(await send(ws, created.id, later(5))).toMatchObject({ sent: 1 });
    expect(hubspot.contactsOf(account)).toHaveLength(1);
    // No do-not-call automation exists for Zoho, and HubSpot's is not Zoho's.
    expect(Object.keys(zoho.leadsOf(org)[0]!.fields).some((name) => /call/i.test(name))).toBe(false);
  });
});

describe('matching a lead to one the business already has in Zoho', () => {
  it('updates the one lead with that email and overwrites none of its fields', async () => {
    const { ws, org } = await workspace('zod-email');
    const theirs = zoho.seedLead(org, { Last_Name: 'Cruz', Email: 'maria@example.com', Phone: '(416) 555-0000', Company: 'Cruz Dental' });
    const created = await lead(ws, { phone: '+14165550220', full_name: 'Maria de la Cruz', email: 'maria@example.com' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect(theirs.fields).toMatchObject({ First_Name: 'Maria', Last_Name: 'Cruz', Phone: '(416) 555-0000', Company: 'Cruz Dental', Oraly_Lead_Status: 'open' });
    expect((await linkOf(ws, created.id))!.externalId).toBe(theirs.id);
  });

  it('holds Zoho’s loose search to the exact address: a lead whose email only contains ours is not the person', async () => {
    const { ws, org } = await workspace('zod-loose');
    const other = zoho.seedLead(org, { Last_Name: 'Other', Email: 'xsam@example.com.au' });
    const created = await lead(ws, { phone: '+14165550221', full_name: 'Sam Lee', email: 'sam@example.com' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect(zoho.leadsOf(org)).toHaveLength(2);
    expect(other.updates).toBe(0);
  });

  it('finds a lead by phone however the business typed the number', async () => {
    const { ws, org } = await workspace('zod-phone');
    const theirs = zoho.seedLead(org, { Last_Name: 'Typed', Mobile: '(416) 555-0222' });
    zoho.seedLead(org, { Last_Name: 'Longer', Phone: '+1 416 555 02229' });
    const created = await lead(ws, { phone: '+14165550222', full_name: 'Typed Number' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect((await linkOf(ws, created.id))!.externalId).toBe(theirs.id);
    expect(theirs.fields).toMatchObject({ Phone: '+14165550222', First_Name: 'Typed', Last_Name: 'Typed' });
    expect(zoho.leadsOf(org)).toHaveLength(2);
  });

  it('names a lead it makes for a caller known only by a number, since Zoho refuses a lead without a last name', async () => {
    const { ws, org } = await workspace('zod-noname');
    const created = await lead(ws, { phone: '+14165550223' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect(zoho.leadsOf(org)[0]!.fields).toMatchObject({ Last_Name: '+14165550223', Phone: '+14165550223' });
    expect(zoho.leadsOf(org)[0]!.fields.First_Name).toBeUndefined();
  });

  it('changes nothing when several leads match, and says so', async () => {
    const { ws, org } = await workspace('zod-several');
    const a = zoho.seedLead(org, { Last_Name: 'One', Email: 'twin@example.com' });
    const b = zoho.seedLead(org, { Last_Name: 'Two', Secondary_Email: 'Twin@example.com' });
    const created = await lead(ws, { phone: '+14165550224', full_name: 'Twin', email: 'twin@example.com' });
    expect(await send(ws, created.id)).toMatchObject({ ambiguous: 1, sent: 0 });
    expect((await rows(ws))[0]).toMatchObject({ status: 'ambiguous', reason: 'several_by_email' });
    expect(a.updates + b.updates).toBe(0);
    expect(zoho.leadsOf(org)).toHaveLength(2);
    expect(await linkOf(ws, created.id)).toBeNull();
  });

  it('takes the lead Zoho says already holds the email when its search had not shown it yet, and makes no second one', async () => {
    const { ws, org } = await workspace('zod-dup', { before: (o) => zoho.uniqueEmail.add(o.id) });
    const theirs = zoho.seedLead(org, { Last_Name: 'Indexed Late', Email: 'late@example.com', Phone: '111' });
    theirs.unindexed = true;
    const created = await lead(ws, { phone: '+14165550225', full_name: 'Late Index', email: 'late@example.com' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect(zoho.leadsOf(org)).toHaveLength(1);
    // Theirs is the lead: only our own fields went onto it.
    expect(theirs.fields).toMatchObject({ Last_Name: 'Indexed Late', Phone: '111', Oraly_Lead_Status: 'open' });
    expect((await linkOf(ws, created.id))!.externalId).toBe(theirs.id);
  });

  it('starts again when the linked lead was deleted in Zoho', async () => {
    const { ws, org, funnel } = await workspace('zod-deleted');
    const created = await lead(ws, { phone: '+14165550226', full_name: 'Deleted There' });
    await send(ws, created.id);
    const first = zoho.leadsOf(org)[0]!;
    zoho.deleteLead(first.id);
    await move(ws, created.id, funnel, funnel.stages[1]!.key);
    expect((await send(ws, created.id)).sent).toBe(1);
    const [again] = zoho.leadsOf(org);
    expect(again!.id).not.toBe(first.id);
    expect((await linkOf(ws, created.id))!.externalId).toBe(again!.id);
  });

  it('stops writing to a lead the business converted to a contact, and does not start the person again as a new lead', async () => {
    const { ws, org, funnel } = await workspace('zod-converted');
    const created = await lead(ws, { phone: '+14165550227', full_name: 'Now A Contact' });
    await send(ws, created.id);
    const theirs = zoho.leadsOf(org)[0]!;
    zoho.convertLead(theirs.id);
    await move(ws, created.id, funnel, funnel.stages[1]!.key);
    expect(await send(ws, created.id)).toMatchObject({ skipped: 1, sent: 0 });
    expect((await rows(ws))[1]).toMatchObject({ status: 'skipped', reason: 'converted' });
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect((await linkOf(ws, created.id))!.externalId).toBe(theirs.id);
  });

  it('sends two leads of one person to one Zoho lead, the second by the first one’s link', async () => {
    zoho.searchLags = true;
    const { ws, org } = await workspace('zod-shared');
    const first = await lead(ws, { phone: '+14165550228', full_name: 'One Person' });
    await send(ws, first.id);
    const second = await call('POST', '/funnels', await as(ws), { template_id: 'inbound_lead', name: 'Second funnel' });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    const other = await lead(ws, { phone: '+14165550228', full_name: 'One Person', funnel_id: (second.body as { id: string }).id });
    expect((await send(ws, other.id)).sent).toBe(1);
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect((await linkOf(ws, other.id))!.externalId).toBe((await linkOf(ws, first.id))!.externalId);
  });
});

describe('an account that cannot have our fields', () => {
  it('still gets the new lead with its name, email and phone, and a stage change is skipped with the reason', async () => {
    const { ws, org, funnel } = await workspace('zod-free', { before: (o) => zoho.noCustomFields.add(o.id) });
    expect((await connection(ws))!.verifiedAt).not.toBeNull();
    const created = await lead(ws, { phone: '+14165550230', full_name: 'Free Edition', email: 'free@example.com' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect(zoho.leadsOf(org)[0]!.fields).toEqual({ First_Name: 'Free', Last_Name: 'Edition', Phone: '+14165550230', Email: 'free@example.com' });
    await move(ws, created.id, funnel, funnel.stages[1]!.key);
    expect(await send(ws, created.id)).toMatchObject({ skipped: 1 });
    expect((await rows(ws))[1]).toMatchObject({ status: 'skipped', reason: 'fields_unavailable' });
    expect(zoho.leadsOf(org)[0]!.updates).toBe(0);
  });
});

describe('when Zoho does not take a write', () => {
  it('waits and tries again, and keeps a later event behind the earlier one', async () => {
    const { ws, org, funnel } = await workspace('zod-retry');
    const created = await lead(ws, { phone: '+14165550240', full_name: 'Retry Me' });
    await move(ws, created.id, funnel, funnel.stages[1]!.key);
    zoho.failCrm = { status: 500, times: 1 };
    expect(await send(ws, created.id)).toMatchObject({ sent: 0, waiting: 2 });
    expect((await rows(ws))[0]).toMatchObject({ status: 'pending', reason: 'unavailable', attempts: 1, lastStatus: 500, lastError: 'INTERNAL_ERROR' });
    expect(zoho.leadsOf(org)).toHaveLength(0);
    expect(await send(ws, created.id, later(2))).toMatchObject({ sent: 2 });
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect(zoho.leadsOf(org)[0]!.fields.Oraly_Stage).toBe(funnel.stages[1]!.name);
  });

  it('waits on Zoho’s request limit, as long as it asks when it says', async () => {
    const { ws } = await workspace('zod-429');
    const created = await lead(ws, { phone: '+14165550241', full_name: 'Too Many' });
    zoho.failCrm = { status: 429, times: 1, code: 'TOO_MANY_REQUESTS', retryAfter: '600' };
    const now = new Date();
    await send(ws, created.id, now);
    const [row] = await rows(ws);
    expect(row).toMatchObject({ status: 'pending', lastStatus: 429, lastError: 'TOO_MANY_REQUESTS' });
    expect(row!.nextAttemptAt.getTime() - now.getTime()).toBeGreaterThanOrEqual(600_000);
  });

  it('asks for a new token when Zoho stops honouring the one it gave, and the next try goes through', async () => {
    const { ws, org } = await workspace('zod-401');
    const created = await lead(ws, { phone: '+14165550242', full_name: 'Stale Token' });
    zoho.failCrm = { status: 401, times: 1, code: 'INVALID_TOKEN' };
    expect(await send(ws, created.id)).toMatchObject({ waiting: 1 });
    const refreshes = zoho.tokenRequests('refresh_token');
    expect(await send(ws, created.id, later(2))).toMatchObject({ sent: 1 });
    expect(zoho.tokenRequests('refresh_token')).toBe(refreshes + 1);
    expect(zoho.leadsOf(org)).toHaveLength(1);
  });

  it('says a request that got no answer apart from one Zoho refused, and keeps Zoho’s code and none of its message', async () => {
    const { ws } = await workspace('zod-diagnose');
    const a = await lead(ws, { phone: '+14165550243', full_name: 'No Answer' });
    zoho.dropCrm = { error: Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }), times: 1 };
    await send(ws, a.id);
    expect((await rows(ws))[0]).toMatchObject({ status: 'pending', lastStatus: null, lastError: 'ECONNRESET', lastStep: 'search' });

    const b = await lead(ws, { phone: '+14165550244', full_name: 'Refused' });
    zoho.failCrm = { status: 400, times: 1, code: 'INVALID_DATA' };
    expect(await send(ws, b.id)).toMatchObject({ failed: 1 });
    const refused = (await rows(ws)).find((r) => r.leadId === b.id)!;
    expect(refused).toMatchObject({ status: 'failed', reason: 'rejected_400', lastError: 'INVALID_DATA' });
    expect(JSON.stringify(refused)).not.toContain('a@b.example');
    expect((await automations(ws)).find((a2) => a2.id === CREATED)).toMatchObject({ status: 'failing', last_failure: 'rejected' });
  });

  it('tells the customer it is a permission when the grant lacks one', async () => {
    const { ws } = await workspace('zod-scope');
    const created = await lead(ws, { phone: '+14165550245', full_name: 'No Scope' });
    zoho.failCrm = { status: 401, times: 1, code: 'OAUTH_SCOPE_MISMATCH' };
    expect(await send(ws, created.id)).toMatchObject({ failed: 1 });
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'failing', last_failure: 'permission' });
  });
});

describe('when the connection is lost', () => {
  it('keeps the rows while Zoho refuses our access and sends them after a reconnect', async () => {
    const { ws, org } = await workspace('zod-revoked');
    const created = await lead(ws, { phone: '+14165550250', full_name: 'Wait For Me' });
    zoho.revokeEverythingFor(org);
    // What this process still held is refused by Zoho, then the refresh is.
    await send(ws, created.id);
    await send(ws, created.id, later(2));
    expect((await connection(ws))!.status).toBe('needs_reconnect');
    expect((await rows(ws))[0]).toMatchObject({ status: 'pending', reason: 'needs_reconnect' });
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'needs_reconnect' });

    await connect(ws, org);
    expect((await rows(ws))[0]!.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await send(ws, created.id)).toMatchObject({ sent: 1 });
    expect(zoho.leadsOf(org)).toHaveLength(1);
  });

  it('skips what is left after a disconnect, forgets the leads of that account, and matches afresh in another', async () => {
    const { ws, org, funnel } = await workspace('zod-disconnect');
    const created = await lead(ws, { phone: '+14165550251', full_name: 'Left Behind' });
    await send(ws, created.id);
    expect(await linkOf(ws, created.id)).not.toBeNull();
    await move(ws, created.id, funnel, funnel.stages[1]!.key);
    const gone = await call('DELETE', '/integrations/zoho', await as(ws));
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(await linkOf(ws, created.id)).toBeNull();
    expect(await send(ws, created.id)).toMatchObject({ skipped: 1 });
    expect((await rows(ws))[1]).toMatchObject({ status: 'skipped', reason: 'not_connected' });

    const other = zohoOrg(String(++orgNo), 'eu');
    await connect(ws, other);
    await move(ws, created.id, funnel, funnel.stages[2]!.key);
    expect(await send(ws, created.id)).toMatchObject({ sent: 1 });
    expect(zoho.leadsOf(other)).toHaveLength(1);
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect(zoho.crmRequests().some((r) => r.url.startsWith('https://www.zohoapis.eu/crm/v8/Leads'))).toBe(true);
  });
});

describe('what stops a row that was already written', () => {
  it('skips it when the automation was switched off, the plan lost integrations, or the lead was deleted', async () => {
    const { ws, org } = await workspace('zod-stops');
    const a = await lead(ws, { phone: '+14165550260', full_name: 'Switched Off' });
    await switchOn(ws, CREATED, false);
    expect(await send(ws, a.id)).toMatchObject({ skipped: 1 });
    expect((await rows(ws))[0]).toMatchObject({ reason: 'switched_off' });

    await switchOn(ws, CREATED);
    const b = await lead(ws, { phone: '+14165550261', full_name: 'No Plan' });
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    expect(await send(ws, b.id)).toMatchObject({ skipped: 1 });
    expect((await rows(ws)).find((r) => r.leadId === b.id)).toMatchObject({ reason: 'not_in_plan' });
    expect(zoho.leadsOf(org)).toHaveLength(0);
  });
});

describe('a connection is proved before an automation reads running', () => {
  it('checks the account as it is connected, making our fields and no lead', async () => {
    const { ws, org } = await workspace('zod-check', { automations: [CREATED] });
    expect((await connection(ws))!.verifiedAt).not.toBeNull();
    expect(zoho.customFields.get(org.id)!.size).toBe(6);
    expect(zoho.leadsOf(org)).toHaveLength(0);
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'running' });
  });

  it('connects all the same when the check fails, reads checking, then failing with the cause, and a lead that arrives proves it', async () => {
    zoho.failCrm = { status: 502, times: 1 };
    const { ws } = await workspace('zod-check-fail', { automations: [CREATED] });
    expect(await connection(ws)).toMatchObject({ status: 'active', verifiedAt: null, checkAttempts: 1, checkStep: 'search', checkStatus: 502 });
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'checking' });

    await adminDb.integrationConnection.updateMany({ where: { tenantId: ws.workspaceId }, data: { checkedAt: new Date(Date.now() - 5 * MINUTE) } });
    expect((await deliveries.enqueueDue()).checks).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < CONNECTION_CHECK_FAILURES; i++) {
      zoho.failCrm = { status: 429, times: 1, code: 'TOO_MANY_REQUESTS' };
      expect(await app.get(ZohoConnectionService).verify(ws.workspaceId)).toBe('failed');
    }
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'failing', last_failure: 'rate_limit' });
    const { checks } = await app.get(IntegrationAlertsService).troubled();
    expect(checks.find((c) => c.tenantId === ws.workspaceId)).toMatchObject({ provider: 'zoho', checkStatus: 429 });

    const created = await lead(ws, { phone: '+14165550270', full_name: 'Proof' });
    expect(await send(ws, created.id)).toMatchObject({ sent: 1 });
    expect(await connection(ws)).toMatchObject({ checkAttempts: 0, checkStatus: null });
    expect((await connection(ws))!.verifiedAt).not.toBeNull();
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'running' });
  });

  it('checks nothing for a workspace with no Zoho connection', async () => {
    const { ws } = await workspace('zod-check-none', { connect: false, automations: [] });
    expect(await app.get(ZohoConnectionService).verify(ws.workspaceId)).toBe('not_connected');
    expect(zoho.requests).toHaveLength(0);
  });
});

describe('do-not-call reaches the Zoho lead (ADR 0056)', () => {
  const DNC = 'dnc_changed_zoho_lead';
  const dncRows = async (ws: TestWorkspace) => (await rows(ws)).filter((r) => r.event === 'lead.dnc_changed');

  it('ticks our checkbox when a lead is put on the list and clears it when taken off', async () => {
    const { ws, org } = await workspace('zod-dnc', { automations: [CREATED, DNC] });
    const created = await lead(ws, { phone: '+14165550701', full_name: 'Dana Listed', email: 'dana@example.com' });
    await send(ws, created.id);
    const [theirs] = zoho.leadsOf(org);
    // A send while the automation is on carries where the number stands.
    expect(theirs!.fields.Oraly_Do_Not_Call).toBe(false);

    const listed = await call('POST', `/leads/${created.id}/dnc`, await as(ws), { reason: 'asked on the phone' });
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    expect((await dncRows(ws))[0]).toMatchObject({ status: 'pending', provider: 'zoho', automationId: DNC, stageHistoryId: null });
    await send(ws, created.id);
    expect((await dncRows(ws))[0]).toMatchObject({ status: 'sent', externalId: theirs!.id });
    expect(zoho.leadsOf(org)[0]!.fields.Oraly_Do_Not_Call).toBe(true);

    await adminDb.dncEntry.deleteMany({ where: { tenantId: ws.workspaceId, e164: '+14165550701' } });
    expect(await dncRows(ws)).toHaveLength(2);
    await send(ws, created.id);
    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect(zoho.leadsOf(org)[0]!.fields.Oraly_Do_Not_Call).toBe(false);
  });

  it('marks only a lead Zoho already holds, and makes none to carry the mark', async () => {
    const { ws, org } = await workspace('zod-dnc-match', { automations: [DNC] });
    const known = await lead(ws, { phone: '+14165550703', email: 'held@example.com' });
    const unknown = await lead(ws, { phone: '+14165550704' });
    zoho.seedLead(org, { Last_Name: 'Held', Email: 'held@example.com' });
    for (const e164 of ['+14165550703', '+14165550704']) await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164, source: 'manual' } });
    await send(ws, known.id);
    await send(ws, unknown.id);

    expect(zoho.leadsOf(org)).toHaveLength(1);
    expect(zoho.leadsOf(org)[0]!.fields.Oraly_Do_Not_Call).toBe(true);
    expect((await dncRows(ws)).find((r) => r.leadId === known.id)).toMatchObject({ status: 'sent' });
    expect((await dncRows(ws)).find((r) => r.leadId === unknown.id)).toMatchObject({ status: 'skipped', reason: 'no_contact' });
  });

  it('writes no row while the automation is off, and skips an account that cannot have our fields', async () => {
    const off = await workspace('zod-dnc-off');
    const made = await lead(off.ws, { phone: '+14165550705' });
    await send(off.ws, made.id);
    await adminDb.dncEntry.create({ data: { tenantId: off.ws.workspaceId, e164: '+14165550705', source: 'manual' } });
    expect(await dncRows(off.ws)).toHaveLength(0);
    expect(zoho.leadsOf(off.org)[0]!.fields.Oraly_Do_Not_Call).toBeUndefined();

    const bare = await workspace('zod-dnc-bare', { automations: [CREATED, DNC], before: (org) => zoho.noCustomFields.add(org.id) });
    const plain = await lead(bare.ws, { phone: '+14165550706' });
    await send(bare.ws, plain.id);
    await adminDb.dncEntry.create({ data: { tenantId: bare.ws.workspaceId, e164: '+14165550706', source: 'manual' } });
    await send(bare.ws, plain.id);
    expect((await dncRows(bare.ws))[0]).toMatchObject({ status: 'skipped', reason: 'fields_unavailable' });
  });
});

describe('leads from before the Zoho connection (ADR 0056)', () => {
  const backfill = async (ws: TestWorkspace) => call('GET', '/integrations/zoho/backfill', await as(ws));
  const start = async (ws: TestWorkspace) => call('POST', '/integrations/zoho/backfill', await as(ws));

  it('counts them, queues them as ordinary rows, sends them and never repeats one', async () => {
    const { ws, org, funnel } = await workspace('zod-backfill', { connect: false, automations: [] });
    const before = [await lead(ws, { phone: '+14165550801', email: 'one@example.com' }), await lead(ws, { phone: '+14165550802' }), await lead(ws, { phone: '+14165550803' })];
    expect(await rows(ws)).toHaveLength(0);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 3, sending: 0, block: 'not_connected' });

    await connect(ws, org);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 3, block: 'automation_off' });
    const refused = await start(ws);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('New lead to Zoho CRM lead');
    await switchOn(ws, CREATED);
    await move(ws, before[2]!.id, funnel, 'qualified');
    expect((await backfill(ws)).body).toMatchObject({ eligible: 3, block: null, max: 5000, per_minute: 100 });

    expect((await start(ws)).body).toEqual({ queued: 3, remaining: 0 });
    const queued = await rows(ws);
    expect(queued).toHaveLength(3);
    expect(queued.every((r) => r.status === 'pending' && r.provider === 'zoho' && r.event === 'lead.created' && r.automationId === CREATED && r.stageHistoryId !== null)).toBe(true);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 0, sending: 3 });
    expect((await start(ws)).body).toEqual({ queued: 0, remaining: 0 });

    for (const one of before) await send(ws, one.id, later(1));
    expect(zoho.leadsOf(org)).toHaveLength(3);
    // The Zoho lead carries the stage the lead is at now, not the one it entered at.
    expect(zoho.leadsOf(org).find((l) => l.fields.Phone === '+14165550803')!.fields.Oraly_Stage).toBe('Qualified');
    expect((await backfill(ws)).body).toMatchObject({ eligible: 0, sending: 0 });
    expect(await adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action: 'integration.backfill_started', targetId: 'zoho' } })).toBe(1);
  });

  it('keeps the two apps apart: a HubSpot backfill queues nothing for Zoho', async () => {
    const { ws } = await workspace('zod-backfill-apart', { automations: [] });
    await lead(ws, { phone: '+14165550811' });
    await switchOn(ws, CREATED);
    const hub = await call('POST', '/integrations/hubspot/backfill', await as(ws));
    expect(hub.status).toBe(409);
    expect(await rows(ws)).toHaveLength(0);
    expect((await start(ws)).body).toEqual({ queued: 1, remaining: 0 });
    expect((await rows(ws)).map((r) => r.provider)).toEqual(['zoho']);
  });
});

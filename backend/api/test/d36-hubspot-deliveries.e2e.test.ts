import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AutomationsResponse, FunnelResponse, LeadDetail } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { HubSpotGateway, IntegrationDeliveryService } from '../src/modules/integrations';
import { type D5Harness, type TestWorkspace, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';
import { type FakeHubSpotAccount, FakeHubSpot, hubAccount } from './hubspot-fixtures';

/*
 * ADR 0055 §5 to §7, the sending: a lead event in a workspace whose HubSpot automation is on
 * becomes an outbox row in the lead's own transaction, and the delivery service writes it to
 * the workspace's HubSpot account. HubSpot is the one thing substituted, at the HTTP boundary.
 *
 * The exit check is the first describe: a new lead becomes a HubSpot contact, and its stage
 * change lands on that same contact.
 *
 * Needs Postgres, Redis and the seed (pnpm infra:up && pnpm db:deploy && pnpm db:seed).
 */

process.env.HUBSPOT_CLIENT_ID = 'test-hubspot-client';
process.env.HUBSPOT_CLIENT_SECRET = 'test-hubspot-secret';
process.env.HUBSPOT_REDIRECT_URI = 'https://api.test/integrations/hubspot/callback';
process.env.PORTAL_URL = 'https://app.test';

const CREATED = 'lead_created_hubspot_contact';
const STAGE = 'stage_changed_hubspot_update';
const MINUTE = 60_000;

let h: D5Harness;
let app: NestFastifyApplication;
let hubspot: FakeHubSpot;
let deliveries: IntegrationDeliveryService;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let hub = 48300000;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  deliveries = app.get(IntegrationDeliveryService);
});

beforeEach(() => {
  hubspot = new FakeHubSpot();
  (app.get(HubSpotGateway) as unknown as { fetch: FakeHubSpot['fetch'] }).fetch = hubspot.fetch;
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

const as = (ws: TestWorkspace) => auth(ws.sub, ws.workspaceId);

async function connect(ws: TestWorkspace, who: FakeHubSpotAccount): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/integrations/hubspot/connect', headers: await as(ws) });
  expect(res.statusCode, res.body).toBe(200);
  const state = new URL((res.json() as { url: string }).url).searchParams.get('state')!;
  const cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  const back = await app.inject({ method: 'GET', url: `/integrations/hubspot/callback?${new URLSearchParams({ state, code: hubspot.codeFor(who) }).toString()}`, headers: { cookie } });
  expect(String(back.headers.location)).toContain('hubspot=connected');
}

async function switchOn(ws: TestWorkspace, id: string, enabled = true): Promise<void> {
  const res = await call('PUT', `/automations/${id}`, await as(ws), { enabled });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** A workspace with Leads, a plan with integrations, a connected HubSpot account and both automations on, unless told otherwise. */
async function workspace(label: string, opts: { connect?: boolean; automations?: string[] } = {}): Promise<{ ws: TestWorkspace; account: FakeHubSpotAccount; funnel: FunnelResponse }> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'growth' } });
  await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  const account = hubAccount(++hub);
  if (opts.connect !== false) await connect(ws, account);
  for (const id of opts.automations ?? [CREATED, STAGE]) await switchOn(ws, id);
  const funnels = await call('GET', '/funnels', await as(ws));
  return { ws, account, funnel: (funnels.body.funnels as FunnelResponse[])[0]! };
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
const linkOf = (ws: TestWorkspace, leadId: string) => adminDb.integrationLink.findFirst({ where: { tenantId: ws.workspaceId, leadId } });
const send = (ws: TestWorkspace, leadId: string, at = new Date()) => deliveries.sendForLead(ws.workspaceId, leadId, at);
const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);

async function automations(ws: TestWorkspace): Promise<AutomationsResponse['items']> {
  const res = await call('GET', '/automations', await as(ws));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body as unknown as AutomationsResponse).items;
}

describe('exit check: a lead reaches HubSpot and its stage follows it', () => {
  it('creates the contact for a new lead, then writes the stage change onto the same contact', async () => {
    const { ws, account, funnel } = await workspace('hsd-exit');
    const created = await lead(ws, { phone: '+14165550201', full_name: 'Maria de la Cruz', email: 'Maria@Example.com' });

    const [row] = await rows(ws);
    expect(row).toMatchObject({ status: 'pending', automationId: CREATED, event: 'lead.created', leadId: created.id, provider: 'hubspot', attempts: 0 });
    expect(await deliveries.enqueueDue()).toMatchObject({ leads: expect.any(Number) });

    expect(await send(ws, created.id)).toEqual({ sent: 1, skipped: 0, ambiguous: 0, failed: 0, waiting: 0 });
    const [contact] = hubspot.contactsOf(account);
    expect(contact!.properties).toMatchObject({
      firstname: 'Maria',
      lastname: 'de la Cruz',
      phone: '+14165550201',
      email: 'maria@example.com',
      oraly_funnel: funnel.name,
      oraly_stage: funnel.stages[0]!.name,
      oraly_lead_status: 'open',
      oraly_lost_reason: '',
    });
    expect(Date.parse(contact!.properties.oraly_stage_changed_at!)).not.toBeNaN();
    expect([...hubspot.groups.get(account.hubId)!]).toEqual(['oraly']);
    expect(hubspot.properties.get(account.hubId)!.size).toBe(5);
    expect((await linkOf(ws, created.id))!.externalId).toBe(contact!.id);
    expect((await rows(ws))[0]).toMatchObject({ status: 'sent', externalId: contact!.id, reason: null, attempts: 1 });
    expect((await rows(ws))[0]!.settledAt).not.toBeNull();

    await move(ws, created.id, funnel, 'lost', { lost_reason: 'no_budget' });
    const before = hubspot.crmRequests().length;
    expect((await send(ws, created.id)).sent).toBe(1);
    // By the stored id: one write, no search, no second contact.
    expect(hubspot.crmRequests().slice(before).map((r) => r.url)).toEqual([`https://api.hubapi.com/crm/v3/objects/contacts/${contact!.id}`]);
    expect(hubspot.contactsOf(account)).toHaveLength(1);
    expect(contact!.properties).toMatchObject({ oraly_lead_status: 'lost', oraly_lost_reason: 'no_budget', firstname: 'Maria' });
    expect((await rows(ws)).map((r) => [r.automationId, r.status])).toEqual([
      [CREATED, 'sent'],
      [STAGE, 'sent'],
    ]);
  });

  it('shows the automations as running, with what was sent', async () => {
    const { ws } = await workspace('hsd-status');
    const created = await lead(ws, { phone: '+14165550202', full_name: 'Sam Lee' });
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'running', recent: { sent: 0, pending: 1, ambiguous: 0, failed: 0 } });
    await send(ws, created.id);
    const items = await automations(ws);
    expect(items.find((a) => a.id === CREATED)).toMatchObject({ status: 'running', recent: { sent: 1, pending: 0 }, last_failure: null });
    expect(items.find((a) => a.app_name !== 'HubSpot' && a.enabled)).toBeUndefined();
  });
});

describe('when a row is written', () => {
  it('writes none without a connection, and none for an automation that is off', async () => {
    const unconnected = await workspace('hsd-unconnected', { connect: false });
    await lead(unconnected.ws, { phone: '+14165550203' });
    expect(await rows(unconnected.ws)).toHaveLength(0);
    expect((await automations(unconnected.ws)).find((a) => a.id === CREATED)!.status).toBe('not_running');

    const stageOnly = await workspace('hsd-stage-only', { automations: [STAGE] });
    const created = await lead(stageOnly.ws, { phone: '+14165550204' });
    expect(await rows(stageOnly.ws)).toHaveLength(0);
    await move(stageOnly.ws, created.id, stageOnly.funnel, 'qualified');
    expect((await rows(stageOnly.ws)).map((r) => r.event)).toEqual(['lead.stage_changed']);
    // No link yet: the stage change finds no contact and makes one.
    expect((await send(stageOnly.ws, created.id)).sent).toBe(1);
    expect(hubspot.contactsOf(stageOnly.account)[0]!.properties.oraly_stage).toBe(stageOnly.funnel.stages.find((s) => s.key === 'qualified')!.name);
  });

  it('writes none in another workspace', async () => {
    const mine = await workspace('hsd-mine');
    const theirs = await workspace('hsd-theirs', { connect: false, automations: [] });
    await lead(theirs.ws, { phone: '+14165550205' });
    expect(await rows(theirs.ws)).toHaveLength(0);
    expect(await rows(mine.ws)).toHaveLength(0);
  });
});

describe('matching a lead to a contact the business already has', () => {
  it('updates the one contact with the lead’s email and overwrites none of its fields', async () => {
    const { ws, account } = await workspace('hsd-email');
    const existing = hubspot.seedContact(account, { email: 'dana@example.com', firstname: 'D.', phone: '' });
    const created = await lead(ws, { phone: '+14165550206', full_name: 'Dana Wright', email: 'dana@example.com' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect(hubspot.contactsOf(account)).toHaveLength(1);
    expect(existing.properties).toMatchObject({ firstname: 'D.', lastname: 'Wright', phone: '+14165550206', oraly_lead_status: 'open' });
    expect((await linkOf(ws, created.id))!.externalId).toBe(existing.id);
  });

  it('finds a contact by phone however HubSpot holds the number', async () => {
    const { ws, account } = await workspace('hsd-phone');
    const existing = hubspot.seedContact(account, { phone: '(416) 555-0207', firstname: 'Lee' });
    const created = await lead(ws, { phone: '+14165550207' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect(hubspot.contactsOf(account)).toHaveLength(1);
    expect(existing.properties.phone).toBe('(416) 555-0207');
    expect(existing.properties.oraly_stage).toBeTruthy();
  });

  it('creates a contact for a lead with only a phone number, and finds it by that number afterwards', async () => {
    const { ws, account, funnel } = await workspace('hsd-phone-only');
    const created = await lead(ws, { phone: '+14165550219' });
    expect((await send(ws, created.id)).sent).toBe(1);
    const [contact] = hubspot.contactsOf(account);
    expect(contact!.properties).toMatchObject({ phone: '+14165550219' });
    expect(Object.keys(contact!.properties)).not.toEqual(expect.arrayContaining(['email', 'firstname', 'lastname']));
    const search = JSON.parse(hubspot.crmRequests().find((r) => r.url.endsWith('/contacts/search'))!.body) as { filterGroups: { filters: { propertyName: string; value: string }[] }[] };
    expect(search.filterGroups.map((g) => [g.filters[0]!.propertyName, g.filters[0]!.value])).toEqual([
      ['phone', '+14165550219'],
      ['mobilephone', '+14165550219'],
      ['hs_searchable_calculated_phone_number', '4165550219'],
      ['hs_searchable_calculated_mobile_number', '4165550219'],
    ]);

    // The link is lost (a disconnect and reconnect of the same account): the phone number finds the contact again.
    await adminDb.integrationLink.deleteMany({ where: { tenantId: ws.workspaceId } });
    await move(ws, created.id, funnel, 'qualified');
    expect((await send(ws, created.id)).sent).toBe(1);
    expect(hubspot.contactsOf(account)).toHaveLength(1);
    expect((await linkOf(ws, created.id))!.externalId).toBe(contact!.id);
  });

  it('changes nothing when several contacts match, and says so', async () => {
    const { ws, account, funnel } = await workspace('hsd-ambiguous');
    const a = hubspot.seedContact(account, { phone: '+14165550208', firstname: 'Front desk' });
    const b = hubspot.seedContact(account, { phone: '416-555-0208', firstname: 'Owner' });
    const created = await lead(ws, { phone: '+14165550208' });
    await move(ws, created.id, funnel, 'qualified');
    expect(await send(ws, created.id)).toMatchObject({ sent: 0, ambiguous: 2, waiting: 0 });
    expect([a.updates, b.updates, hubspot.contactsOf(account).length]).toEqual([0, 0, 2]);
    expect(await linkOf(ws, created.id)).toBeNull();
    expect((await rows(ws)).map((r) => [r.status, r.reason])).toEqual([
      ['ambiguous', 'several_by_phone'],
      ['ambiguous', 'several_by_phone'],
    ]);
    expect((await automations(ws)).find((x) => x.id === CREATED)).toMatchObject({ status: 'running', recent: { ambiguous: 1 } });
  });

  it('starts again when the linked contact was deleted in HubSpot', async () => {
    const { ws, account, funnel } = await workspace('hsd-deleted');
    const created = await lead(ws, { phone: '+14165550209', full_name: 'Ana Ruiz' });
    await send(ws, created.id);
    const first = hubspot.contactsOf(account)[0]!;
    hubspot.deleteContact(first.id);
    await move(ws, created.id, funnel, 'qualified');
    expect((await send(ws, created.id)).sent).toBe(1);
    const [second] = hubspot.contactsOf(account);
    expect(second!.id).not.toBe(first.id);
    expect(second!.properties).toMatchObject({ firstname: 'Ana', oraly_stage: funnel.stages.find((s) => s.key === 'qualified')!.name });
    expect((await linkOf(ws, created.id))!.externalId).toBe(second!.id);
  });
});

describe('when HubSpot does not take a write', () => {
  it('waits and tries again, and keeps a later event behind the earlier one', async () => {
    const { ws, account, funnel } = await workspace('hsd-retry');
    const created = await lead(ws, { phone: '+14165550210', full_name: 'Kim Park' });
    await move(ws, created.id, funnel, 'qualified');
    hubspot.failCrm = { status: 503, times: 1 };
    expect(await send(ws, created.id)).toEqual({ sent: 0, skipped: 0, ambiguous: 0, failed: 0, waiting: 2 });
    let [first, second] = await rows(ws);
    expect(first).toMatchObject({ status: 'pending', attempts: 1, reason: 'unavailable', lastStep: 'search', lastStatus: 503 });
    expect(first!.lastAttemptAt).not.toBeNull();
    expect(second!.lastAttemptAt).toBeNull();
    expect(first!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(second).toMatchObject({ status: 'pending', attempts: 0 });
    expect(hubspot.contactsOf(account)).toHaveLength(0);

    // Not due yet: nothing is sent, not even the later event.
    expect(await send(ws, created.id)).toMatchObject({ sent: 0, waiting: 2 });
    expect(await send(ws, created.id, later(2))).toMatchObject({ sent: 2, waiting: 0 });
    [first, second] = await rows(ws);
    expect([first!.attempts, second!.attempts]).toEqual([2, 1]);
    // Sent on the second try, and still says what the first one met.
    expect(first).toMatchObject({ status: 'sent', reason: null, lastStep: 'search', lastStatus: 503 });
    expect(second).toMatchObject({ status: 'sent', lastStep: null, lastStatus: null, lastError: null });
    expect(hubspot.contactsOf(account)[0]!.properties.oraly_stage).toBe(funnel.stages.find((s) => s.key === 'qualified')!.name);
  });

  it('waits as long as HubSpot asks on a 429', async () => {
    const { ws } = await workspace('hsd-429');
    const created = await lead(ws, { phone: '+14165550211', full_name: 'Jo Hart' });
    hubspot.failCrm = { status: 429, times: 1, retryAfter: '600', body: { errorType: 'RATE_LIMIT', policyName: 'DAILY', message: 'You have reached your daily limit.' } };
    await send(ws, created.id);
    const [row] = await rows(ws);
    expect(row!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 9 * MINUTE);
    expect(row).toMatchObject({ lastStep: 'search', lastStatus: 429, lastError: 'RATE_LIMIT/DAILY' });
  });

  it('says a request that got no answer apart from one HubSpot refused', async () => {
    const { ws } = await workspace('hsd-no-answer');
    const created = await lead(ws, { phone: '+14165550216', full_name: 'Di Wong' });
    hubspot.dropCrm = { error: new DOMException('The operation timed out.', 'TimeoutError'), times: 1 };
    expect(await send(ws, created.id)).toMatchObject({ waiting: 1 });
    expect((await rows(ws))[0]).toMatchObject({ reason: 'unavailable', attempts: 1, lastStep: 'search', lastStatus: null, lastError: 'timeout' });

    hubspot.dropCrm = { error: new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }), times: 1 };
    await send(ws, created.id, later(2));
    expect((await rows(ws))[0]).toMatchObject({ attempts: 2, lastStep: 'search', lastStatus: null, lastError: 'ECONNRESET' });
  });

  it('says so when it was the access token that could not be had', async () => {
    const { ws } = await workspace('hsd-token');
    const created = await lead(ws, { phone: '+14165550217', full_name: 'Sam Ito' });
    hubspot.down.add('token');
    expect(await send(ws, created.id)).toMatchObject({ waiting: 1 });
    expect((await rows(ws))[0]).toMatchObject({ status: 'pending', reason: 'unavailable', attempts: 1, lastStep: 'refresh', lastStatus: 500 });
    expect(hubspot.crmRequests()).toHaveLength(0);
  });

  it('keeps HubSpot’s category for a refusal and none of its message', async () => {
    const { ws } = await workspace('hsd-category');
    const created = await lead(ws, { phone: '+14165550218', email: 'ray.diaz@example.com', full_name: 'Ray Diaz' });
    hubspot.failCrm = { status: 400, times: 1, body: { category: 'VALIDATION_ERROR', message: 'Email address ray.diaz@example.com is invalid, phone +14165550218' } };
    expect(await send(ws, created.id)).toMatchObject({ failed: 1 });
    const [row] = await rows(ws);
    expect(row).toMatchObject({ status: 'failed', reason: 'rejected_400', lastStatus: 400, lastError: 'VALIDATION_ERROR' });
    expect(JSON.stringify(row)).not.toMatch(/ray\.diaz|4165550218|invalid/);
  });

  it('gives up after eight tries', async () => {
    const { ws } = await workspace('hsd-give-up');
    const created = await lead(ws, { phone: '+14165550212', full_name: 'Al Reed' });
    await adminDb.integrationDelivery.updateMany({ where: { tenantId: ws.workspaceId }, data: { attempts: 7 } });
    hubspot.failCrm = { status: 500, times: 5 };
    expect(await send(ws, created.id)).toMatchObject({ failed: 1, waiting: 0 });
    expect((await rows(ws))[0]).toMatchObject({ status: 'failed', reason: 'gave_up', attempts: 8, lastStep: 'search', lastStatus: 500 });
  });

  it('fails a write HubSpot refuses outright, and the automation reads failing', async () => {
    const { ws } = await workspace('hsd-refused');
    const created = await lead(ws, { phone: '+14165550213', full_name: 'Bo Chan' });
    hubspot.failCrm = { status: 403, times: 1, body: { category: 'MISSING_SCOPES' } };
    expect(await send(ws, created.id)).toMatchObject({ failed: 1 });
    expect((await rows(ws))[0]).toMatchObject({ status: 'failed', reason: 'rejected_403', attempts: 1, lastStep: 'search', lastStatus: 403, lastError: 'MISSING_SCOPES' });
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'failing', recent: { failed: 1 }, last_failure: 'permission' });
  });

  it('writes off a row older than seven days', async () => {
    const { ws, account } = await workspace('hsd-expired');
    const created = await lead(ws, { phone: '+14165550214' });
    await adminDb.integrationDelivery.updateMany({ where: { tenantId: ws.workspaceId }, data: { createdAt: new Date(Date.now() - 8 * 24 * 60 * MINUTE) } });
    expect(await send(ws, created.id)).toMatchObject({ failed: 1 });
    expect((await rows(ws))[0]).toMatchObject({ status: 'failed', reason: 'expired' });
    expect(hubspot.contactsOf(account)).toHaveLength(0);
  });
});

describe('when the connection is lost', () => {
  it('keeps the rows while HubSpot refuses our access and sends them after a reconnect', async () => {
    const { ws, account } = await workspace('hsd-reconnect');
    const created = await lead(ws, { phone: '+14165550215', full_name: 'Ed Moss' });
    hubspot.uninstall(account);
    expect(await send(ws, created.id)).toMatchObject({ sent: 0, waiting: 1 });
    expect((await rows(ws))[0]).toMatchObject({ status: 'pending', reason: 'needs_reconnect', attempts: 0 });
    expect((await automations(ws)).find((a) => a.id === CREATED)!.status).toBe('needs_reconnect');
    // Nothing new is written while it is down.
    await lead(ws, { phone: '+14165550216' });
    expect(await rows(ws)).toHaveLength(1);

    await connect(ws, account);
    expect((await rows(ws))[0]!.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await send(ws, created.id)).toMatchObject({ sent: 1 });
    expect(hubspot.contactsOf(account)[0]!.properties.firstname).toBe('Ed');
  });

  it('skips what is left after a disconnect and forgets the contacts of that account', async () => {
    const { ws, account, funnel } = await workspace('hsd-disconnect');
    const created = await lead(ws, { phone: '+14165550217', full_name: 'Fay Ito' });
    await send(ws, created.id);
    await move(ws, created.id, funnel, 'qualified');
    expect((await call('DELETE', '/integrations/hubspot', await as(ws))).status).toBe(200);
    expect(await linkOf(ws, created.id)).toBeNull();
    expect(await send(ws, created.id)).toMatchObject({ skipped: 1 });
    expect((await rows(ws))[1]).toMatchObject({ status: 'skipped', reason: 'not_connected' });
    expect(hubspot.contactsOf(account)[0]!.updates).toBe(0);
  });
});

describe('what stops a row that was already written', () => {
  it('skips it when the automation was switched off, the plan lost integrations, or the lead was deleted', async () => {
    const off = await workspace('hsd-switched-off');
    const a = await lead(off.ws, { phone: '+14165550218' });
    await switchOn(off.ws, CREATED, false);
    expect(await send(off.ws, a.id)).toMatchObject({ skipped: 1 });
    expect((await rows(off.ws))[0]!.reason).toBe('switched_off');

    const downgraded = await workspace('hsd-downgraded');
    const b = await lead(downgraded.ws, { phone: '+14165550219' });
    await adminDb.tenant.update({ where: { id: downgraded.ws.workspaceId }, data: { planTier: 'starter' } });
    expect(await send(downgraded.ws, b.id)).toMatchObject({ skipped: 1 });
    expect((await rows(downgraded.ws))[0]!.reason).toBe('not_in_plan');

    const deleted = await workspace('hsd-lead-deleted');
    const c = await lead(deleted.ws, { phone: '+14165550220' });
    expect((await call('DELETE', `/leads/${c.id}`, await as(deleted.ws))).status).toBe(200);
    expect(await send(deleted.ws, c.id)).toMatchObject({ skipped: 1 });
    expect((await rows(deleted.ws))[0]!.reason).toBe('lead_gone');

    for (const w of [off, downgraded, deleted]) expect(hubspot.contactsOf(w.account)).toHaveLength(0);
  });

  it('sends a settled row never again', async () => {
    const { ws, account } = await workspace('hsd-once');
    const created = await lead(ws, { phone: '+14165550221', full_name: 'Gus Ode' });
    await send(ws, created.id);
    const before = hubspot.crmRequests().length;
    expect(await send(ws, created.id)).toEqual({ sent: 0, skipped: 0, ambiguous: 0, failed: 0, waiting: 0 });
    expect(hubspot.crmRequests()).toHaveLength(before);
    expect(hubspot.contactsOf(account)).toHaveLength(1);
  });
});

describe('what the customer and staff are told about a failed send', () => {
  it('tells the customer the kind of cause, and only while the automation is failing', async () => {
    const { ws } = await workspace('hsd-cause');
    const created = await lead(ws, { phone: '+14165550220', full_name: 'Uma Roy' });
    await adminDb.integrationDelivery.updateMany({ where: { tenantId: ws.workspaceId }, data: { attempts: 7 } });
    hubspot.failCrm = { status: 429, times: 1, body: { errorType: 'RATE_LIMIT', policyName: 'DAILY' } };
    await send(ws, created.id);
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'failing', last_failure: 'rate_limit' });

    // A later send that goes through ends it.
    const next = await lead(ws, { phone: '+14165550221', full_name: 'Val Ng' });
    await send(ws, next.id);
    expect((await automations(ws)).find((a) => a.id === CREATED)).toMatchObject({ status: 'running', last_failure: null });
  });

  it('shows staff the connection, the switches and each send with what its failed try met', async () => {
    const { ws, account } = await workspace('hsd-staff');
    const other = await workspace('hsd-staff-other');
    const created = await lead(ws, { phone: '+14165550222', email: 'staff.view@example.com', full_name: 'Wes Lund' });
    await lead(other.ws, { phone: '+14165550223' });
    hubspot.failCrm = { status: 403, times: 1, body: { category: 'MISSING_SCOPES', message: 'staff.view@example.com lacks scopes' } };
    await send(ws, created.id);
    const run = created.id.slice(0, 8);
    const row = await adminDb.staffUser.create({ data: { authProviderId: `google-oauth2|d36ro-${run}`, email: `d36ro-${run}@staff.test`, role: 'read_only' } });
    const staff = { authorization: `Bearer ${await h.staffTenant.mint(row.authProviderId, { mfa: true })}` };

    const overview = await call('GET', `/admin/customers/${ws.workspaceId}/integrations`, staff);
    expect(overview.status, JSON.stringify(overview.body)).toBe(200);
    expect(overview.body).toMatchObject({
      connections: [{ provider: 'hubspot', status: 'active', account_id: String(account.hubId), account_name: account.domain }],
      automations: [{ id: CREATED, enabled: true, app_name: 'HubSpot' }, { id: STAGE, enabled: true }],
    });

    const list = await call('GET', `/admin/customers/${ws.workspaceId}/integration-deliveries`, staff);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect((list.body.items as unknown[])[0]).toMatchObject({
      automation_id: CREATED,
      automation_name: 'New lead to HubSpot contact',
      event: 'lead.created',
      lead_id: created.id,
      status: 'failed',
      reason: 'rejected_403',
      next_attempt_at: null,
      last_step: 'search',
      last_status: 403,
      last_error: 'MISSING_SCOPES',
    });
    // Nothing of the grant, of the person who connected, or of the lead beyond its id.
    expect(JSON.stringify([overview.body, list.body])).not.toMatch(/refresh|token|admin@hub|staff\.view|4165550222/);

    expect((await call('GET', `/admin/customers/${ws.workspaceId}/integration-deliveries?status=sent`, staff)).body.items).toHaveLength(0);
    expect((await call('GET', `/admin/customers/${ws.workspaceId}/integration-deliveries?status=nope`, staff)).status).toBe(422);
    expect((await call('GET', '/admin/customers/not-a-uuid/integrations', staff)).status).toBe(404);
  });

  it('keeps the staff routes from a customer', async () => {
    const { ws } = await workspace('hsd-staff-guard');
    for (const path of ['integrations', 'integration-deliveries']) {
      expect((await call('GET', `/admin/customers/${ws.workspaceId}/${path}`, await as(ws))).status).toBe(401);
    }
  });
});

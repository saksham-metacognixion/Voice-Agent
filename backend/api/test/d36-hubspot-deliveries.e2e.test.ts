import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type AutomationFailuresResponse, type AutomationsResponse, CONNECTION_CHECK_FAILURES, type FunnelResponse, type LeadDetail } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { HubSpotConnectionService, HubSpotGateway, IntegrationAlertsService, IntegrationDeliveryService } from '../src/modules/integrations';
import { connectionsDueWhere } from '../src/modules/integrations/hubspot-connection.service';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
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
const DNC = 'dnc_changed_hubspot_contact';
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
    expect(hubspot.properties.get(account.hubId)!.size).toBe(6);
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
    // The newest search: connecting made one of its own, for the check.
    const search = JSON.parse(hubspot.crmRequests().filter((r) => r.url.endsWith('/contacts/search')).at(-1)!.body) as { filterGroups: { filters: { propertyName: string; value: string }[] }[] };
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
    const before = hubspot.crmRequests().length;
    expect(await send(ws, created.id)).toMatchObject({ waiting: 1 });
    expect((await rows(ws))[0]).toMatchObject({ status: 'pending', reason: 'unavailable', attempts: 1, lastStep: 'refresh', lastStatus: 500 });
    expect(hubspot.crmRequests()).toHaveLength(before);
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

describe('do-not-call reaches HubSpot (15 Dec)', () => {
  const dncRows = async (ws: TestWorkspace) => (await rows(ws)).filter((r) => r.event === 'lead.dnc_changed');

  it('marks the contact when the lead is put on the list and clears the mark when it is taken off', async () => {
    const { ws, account } = await workspace('hsd-dnc', { automations: [CREATED, DNC] });
    const created = await lead(ws, { phone: '+14165550701', full_name: 'Dee Enn', email: 'dee@example.com' });
    await send(ws, created.id);
    const contact = hubspot.contactsOf(account)[0]!;
    // With the automation on, a new contact says where its number stands from the start.
    expect(contact.properties.oraly_do_not_call).toBe('false');

    const listed = await call('POST', `/leads/${created.id}/dnc`, await as(ws), { reason: 'asked on the phone' });
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const [added] = await dncRows(ws);
    expect(added).toMatchObject({ status: 'pending', automationId: DNC, leadId: created.id, stageHistoryId: null });
    await send(ws, created.id);
    expect(contact.properties.oraly_do_not_call).toBe('true');
    expect((await dncRows(ws))[0]).toMatchObject({ status: 'sent', externalId: contact.id });
    expect(hubspot.contactsOf(account)).toHaveLength(1);

    await adminDb.dncEntry.deleteMany({ where: { tenantId: ws.workspaceId, e164: '+14165550701' } });
    expect(await dncRows(ws)).toHaveLength(2);
    await send(ws, created.id);
    expect(contact.properties.oraly_do_not_call).toBe('false');
  });

  it('ends on the list as it stands, whatever order the rows are sent in', async () => {
    const { ws, account } = await workspace('hsd-dnc-order', { automations: [CREATED, DNC] });
    const created = await lead(ws, { phone: '+14165550702', email: 'order@example.com' });
    await send(ws, created.id);
    // Added and removed before anything was sent: both rows find the number off the list.
    const entry = await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: '+14165550702', source: 'manual' } });
    await adminDb.dncEntry.delete({ where: { id: entry.id } });
    expect(await dncRows(ws)).toHaveLength(2);
    await send(ws, created.id);
    expect(hubspot.contactsOf(account)[0]!.properties.oraly_do_not_call).toBe('false');
    expect((await dncRows(ws)).map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  it('marks a contact the business already had, and makes none for a lead that has no contact', async () => {
    const { ws, account } = await workspace('hsd-dnc-match', { automations: [DNC] });
    const known = hubspot.seedContact(account, { email: 'known@example.com', firstname: 'Known' });
    const withContact = await lead(ws, { phone: '+14165550703', email: 'known@example.com' });
    const without = await lead(ws, { phone: '+14165550704' });
    for (const e164 of ['+14165550703', '+14165550704']) await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164, source: 'manual' } });
    await send(ws, withContact.id);
    await send(ws, without.id);

    expect(known.properties).toMatchObject({ oraly_do_not_call: 'true', firstname: 'Known' });
    expect(await linkOf(ws, withContact.id)).toMatchObject({ externalId: known.id });
    expect(hubspot.contactsOf(account)).toHaveLength(1);
    expect((await dncRows(ws)).find((r) => r.leadId === without.id)).toMatchObject({ status: 'skipped', reason: 'no_contact' });
  });

  it('writes no row while the automation is off, for a number no lead has, or in another workspace', async () => {
    const { ws } = await workspace('hsd-dnc-off');
    const other = await workspace('hsd-dnc-other', { automations: [CREATED, DNC] });
    await lead(ws, { phone: '+14165550705' });
    await lead(other.ws, { phone: '+14165550706' });
    await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: '+14165550705', source: 'manual' } });
    await adminDb.dncEntry.create({ data: { tenantId: other.ws.workspaceId, e164: '+14165550799', source: 'manual' } });
    await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: '+14165550706', source: 'manual' } });
    expect(await dncRows(ws)).toHaveLength(0);
    expect(await dncRows(other.ws)).toHaveLength(0);
  });
});

describe('leads from before the connection (15 Dec)', () => {
  const backfill = async (ws: TestWorkspace) => call('GET', '/integrations/hubspot/backfill', await as(ws));
  const start = async (ws: TestWorkspace) => call('POST', '/integrations/hubspot/backfill', await as(ws));

  it('counts them, queues them at a pace, sends them as ordinary rows and never repeats one', async () => {
    const { ws, account, funnel } = await workspace('hsd-backfill', { connect: false, automations: [] });
    const before = [await lead(ws, { phone: '+14165550801', email: 'one@example.com' }), await lead(ws, { phone: '+14165550802' }), await lead(ws, { phone: '+14165550803' })];
    expect(await rows(ws)).toHaveLength(0);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 3, sending: 0, block: 'not_connected' });

    await connect(ws, account);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 3, block: 'automation_off' });
    expect((await start(ws)).status).toBe(409);
    await switchOn(ws, CREATED);
    // One of them reaches HubSpot on its own first: it is no longer owed.
    await move(ws, before[2]!.id, funnel, 'qualified');
    expect((await backfill(ws)).body).toMatchObject({ eligible: 3, block: null, max: 5000, per_minute: 100 });

    const started = await start(ws);
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body).toEqual({ queued: 3, remaining: 0 });
    const queued = await rows(ws);
    expect(queued).toHaveLength(3);
    expect(queued.every((r) => r.status === 'pending' && r.event === 'lead.created' && r.automationId === CREATED && r.stageHistoryId !== null)).toBe(true);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 0, sending: 3 });
    // A second press finds nothing left.
    expect((await start(ws)).body).toEqual({ queued: 0, remaining: 0 });
    expect(await rows(ws)).toHaveLength(3);

    for (const one of before) await send(ws, one.id, later(1));
    expect(hubspot.contactsOf(account)).toHaveLength(3);
    // The contact carries the stage the lead is at now, not the one it entered at.
    const moved = hubspot.contactsOf(account).find((c) => c.properties.phone === '+14165550803')!;
    expect(moved.properties.oraly_stage).toBe('Qualified');
    expect((await backfill(ws)).body).toMatchObject({ eligible: 0, sending: 0 });
    expect((await start(ws)).body).toEqual({ queued: 0, remaining: 0 });
    expect(await adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action: 'integration.backfill_started' } })).toBe(1);
  });

  it('spreads a large request so that new leads are not behind it', async () => {
    const { ws } = await workspace('hsd-backfill-pace', { automations: [] });
    const first = await lead(ws, { phone: '+14165550811' });
    const history = await adminDb.stageHistory.findFirstOrThrow({ where: { leadId: first.id } });
    const full = await adminDb.lead.findUniqueOrThrow({ where: { id: first.id } });
    // 250 more leads of the same shape, written directly: the pace is what is under test.
    for (let i = 0; i < 250; i += 1) {
      const contact = await adminDb.contact.create({ data: { tenantId: ws.workspaceId, phoneE164: `+1416556${String(1000 + i)}` } });
      const copy = await adminDb.lead.create({ data: { tenantId: ws.workspaceId, funnelId: full.funnelId, stageId: full.stageId, contactId: contact.id, consentSource: full.consentSource } });
      await adminDb.stageHistory.create({ data: { tenantId: ws.workspaceId, leadId: copy.id, funnelId: history.funnelId, toStageId: history.toStageId, decision: history.decision, actorType: history.actorType } });
    }
    await switchOn(ws, CREATED);
    expect((await start(ws)).body).toEqual({ queued: 251, remaining: 0 });
    const due = (await rows(ws)).map((r) => r.nextAttemptAt.getTime()).sort((a, b) => a - b);
    const minutesAfterFirst = due.map((t) => Math.round((t - due[0]!) / MINUTE));
    expect(minutesAfterFirst.filter((m) => m === 0)).toHaveLength(100);
    expect(minutesAfterFirst.filter((m) => m === 1)).toHaveLength(100);
    expect(minutesAfterFirst.filter((m) => m === 2)).toHaveLength(51);
  });

  it('leaves out closed, deleted and already linked leads, and leads of another workspace', async () => {
    const { ws, account, funnel } = await workspace('hsd-backfill-who', { automations: [] });
    const open = await lead(ws, { phone: '+14165550821' });
    const lost = await lead(ws, { phone: '+14165550822' });
    const gone = await lead(ws, { phone: '+14165550823' });
    const linked = await lead(ws, { phone: '+14165550824' });
    await move(ws, lost.id, funnel, 'lost', { lost_reason: 'not_interested' });
    expect((await call('DELETE', `/leads/${gone.id}`, await as(ws))).status).toBe(200);
    await adminDb.integrationLink.create({ data: { tenantId: ws.workspaceId, provider: 'hubspot', leadId: linked.id, externalId: hubspot.seedContact(account, { phone: '+14165550824' }).id } });
    await switchOn(ws, CREATED);

    expect((await backfill(ws)).body).toMatchObject({ eligible: 1 });
    expect((await start(ws)).body).toEqual({ queued: 1, remaining: 0 });
    expect((await rows(ws)).map((r) => r.leadId)).toEqual([open.id]);

    const stranger = await workspace('hsd-backfill-stranger');
    expect((await backfill(stranger.ws)).body).toMatchObject({ eligible: 0 });
  });

  it('counts only what it would queue, and only its own rows as sending', async () => {
    const { ws, account } = await workspace('hsd-backfill-count', { automations: [] });
    const waiting = await lead(ws, { phone: '+14165550831' });
    const refused = await lead(ws, { phone: '+14165550832' });
    // A lead with no stage row has nothing to send: it is neither counted nor queued.
    const first = await adminDb.lead.findUniqueOrThrow({ where: { id: waiting.id } });
    const bare = await adminDb.contact.create({ data: { tenantId: ws.workspaceId, phoneE164: '+14165550833' } });
    await adminDb.lead.create({ data: { tenantId: ws.workspaceId, funnelId: first.funnelId, stageId: first.stageId, contactId: bare.id, consentSource: first.consentSource } });
    // HubSpot refused this lead's details as invalid: asking again changes nothing.
    await adminDb.integrationDelivery.create({
      data: { tenantId: ws.workspaceId, provider: 'hubspot', automationId: CREATED, event: 'lead.created', leadId: refused.id, dedupeKey: `test:${refused.id}:refused`, status: 'failed', reason: 'rejected_400', settledAt: new Date() },
    });
    await switchOn(ws, CREATED);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 1, sending: 0 });

    // A lead made now is sent by the automation itself: waiting, but not an earlier lead being sent.
    const fresh = await lead(ws, { phone: '+14165550834' });
    expect((await rows(ws)).filter((r) => r.status === 'pending').map((r) => r.leadId)).toEqual([fresh.id]);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 1, sending: 0 });

    expect((await start(ws)).body).toEqual({ queued: 1, remaining: 0 });
    expect((await backfill(ws)).body).toMatchObject({ eligible: 0, sending: 1 });
    expect((await send(ws, waiting.id, later(1))).sent).toBe(1);
    expect(hubspot.contactsOf(account)).toHaveLength(1);
    expect((await backfill(ws)).body).toMatchObject({ eligible: 0, sending: 0 });
  });

  it('sends two leads of one person to one contact, the second by the first one\u2019s link', async () => {
    const { ws, account, funnel } = await workspace('hsd-backfill-pair', { automations: [] });
    const source = await lead(ws, { phone: '+14165550841', consent_source: 'written' });
    const other = await call('POST', '/funnels', await as(ws), { template_id: 'quote' });
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    const handed = await call('POST', `/leads/${source.id}/handoff`, await as(ws), { funnel_id: (other.body as unknown as FunnelResponse).id });
    expect(handed.status, JSON.stringify(handed.body)).toBe(201);
    const next = handed.body as unknown as LeadDetail;
    expect(funnel.id).not.toBe(next.funnel_id);

    await switchOn(ws, CREATED);
    await switchOn(ws, DNC);
    expect((await start(ws)).body).toEqual({ queued: 2, remaining: 0 });
    const due = new Map((await rows(ws)).map((r) => [r.leadId, r.nextAttemptAt.getTime()]));
    expect(Math.round((due.get(next.id)! - due.get(source.id)!) / MINUTE)).toBe(5);

    expect((await send(ws, source.id, later(1))).sent).toBe(1);
    // Not due yet, and nothing else of this lead is: it waits for its slot.
    expect(await send(ws, next.id, later(1))).toMatchObject({ sent: 0, waiting: 1 });

    // A do-not-call change arrives before the slot: the earlier row goes first, at once, and neither waits.
    await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: '+14165550841', source: 'manual' } });
    const before = hubspot.crmRequests().length;
    expect(await send(ws, next.id, later(1))).toMatchObject({ sent: 2, waiting: 0 });
    // By the other lead's contact: no search (HubSpot's lags a create), no second contact.
    expect(hubspot.crmRequests().slice(before).some((r) => r.url.endsWith('/contacts/search'))).toBe(false);
    const [contact] = hubspot.contactsOf(account);
    expect(hubspot.contactsOf(account)).toHaveLength(1);
    expect((await linkOf(ws, source.id))!.externalId).toBe(contact!.id);
    expect((await linkOf(ws, next.id))!.externalId).toBe(contact!.id);
    expect(contact!.properties.oraly_do_not_call).toBe('true');
  });

  it('is the owner\u2019s and admin\u2019s, behind the flag and the plan, and two presses at once queue each lead once', async () => {
    const { ws } = await workspace('hsd-backfill-gates', { automations: [] });
    for (let i = 0; i < 4; i += 1) await lead(ws, { phone: `+1416555085${i}` });
    await switchOn(ws, CREATED);

    const editor = await addMember(ws.workspaceId, 'hsd-backfill-editor', 'editor');
    expect((await call('GET', '/integrations/hubspot/backfill', await auth(editor.sub, ws.workspaceId))).status).toBe(403);
    expect((await call('POST', '/integrations/hubspot/backfill', await auth(editor.sub, ws.workspaceId))).status).toBe(403);

    const config = app.get(PlatformConfigService);
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    await config.invalidateWorkspace(ws.workspaceId);
    expect((await start(ws)).body).toMatchObject({ code: 'INTEGRATION_NOT_IN_PLAN' });
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'growth' } });
    await adminDb.tenantOverride.update({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: false } } });
    await config.invalidateWorkspace(ws.workspaceId);
    expect((await start(ws)).body).toMatchObject({ code: 'LEADS_DISABLED' });
    expect(await rows(ws)).toHaveLength(0);
    await adminDb.tenantOverride.update({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: true } } });
    await config.invalidateWorkspace(ws.workspaceId);

    const admin = await addMember(ws.workspaceId, 'hsd-backfill-admin', 'admin');
    const presses = await Promise.all([start(ws), call('POST', '/integrations/hubspot/backfill', await auth(admin.sub, ws.workspaceId))]);
    expect(presses.map((p) => p.status)).toEqual([200, 200]);
    expect(presses.map((p) => (p.body as { queued: number }).queued).sort()).toEqual([0, 4]);
    expect(await rows(ws)).toHaveLength(4);
  });
});

describe('a connection is proved before an automation reads running (15 Dec)', () => {
  const connectionOf = (ws: TestWorkspace) => adminDb.integrationConnection.findFirstOrThrow({ where: { tenantId: ws.workspaceId } });
  const verify = (ws: TestWorkspace, at = new Date()) => app.get(HubSpotConnectionService).verify(ws.workspaceId, at);
  const statusOf = async (ws: TestWorkspace) => (await automations(ws)).find((a) => a.id === CREATED)!;
  /** Whether the tick would hand this workspace's connection to the queue. The tick's own list is capped and holds other runs' workspaces. */
  const due = async (ws: TestWorkspace, at = new Date()) => (await adminDb.integrationConnection.count({ where: { ...connectionsDueWhere(CONNECTION_CHECK_FAILURES, at), tenantId: ws.workspaceId } })) === 1;

  it('checks the account as it is connected, without making a contact, and the automation reads running', async () => {
    const { ws, account } = await workspace('hsc-pass');
    expect((await connectionOf(ws)).verifiedAt).not.toBeNull();
    expect(await connectionOf(ws)).toMatchObject({ checkAttempts: 0, checkedAt: null, checkError: null });
    // Our properties were made and one search ran; no contact was written.
    expect(hubspot.properties.get(account.hubId)!.size).toBe(6);
    const search = JSON.parse(hubspot.crmRequests().find((r) => r.url.endsWith('/contacts/search'))!.body) as { filterGroups: { filters: { value: string }[] }[] };
    expect(search.filterGroups[0]!.filters[0]!.value).toBe('connection-check@oraly.invalid');
    expect(hubspot.contactsOf(account)).toHaveLength(0);
    expect(await statusOf(ws)).toMatchObject({ status: 'running', last_failure: null });
  });

  it('connects all the same when the check fails, reads checking, and running once a later check passes', async () => {
    hubspot.failCrm = { status: 502, times: 1 };
    const { ws } = await workspace('hsc-late');
    expect(await connectionOf(ws)).toMatchObject({ status: 'active', verifiedAt: null, checkAttempts: 1, checkStep: 'search', checkStatus: 502 });
    expect(await statusOf(ws)).toMatchObject({ status: 'checking', last_failure: null });

    // Not again at once; two minutes later the tick hands it to the queue.
    expect(await due(ws)).toBe(false);
    expect(await due(ws, later(3))).toBe(true);

    expect(await verify(ws)).toBe('verified');
    expect(await connectionOf(ws)).toMatchObject({ checkAttempts: 0, checkedAt: null, checkStep: null, checkStatus: null });
    expect(await statusOf(ws)).toMatchObject({ status: 'running' });
    expect(await due(ws, later(60))).toBe(false);
  });

  it('reads failing with the cause after three failed checks, checks less often, and a lead that arrives proves it', async () => {
    hubspot.failCrm = { status: 403, times: 3, body: { category: 'MISSING_SCOPES' } };
    const { ws } = await workspace('hsc-fail');
    expect(await verify(ws)).toBe('failed');
    expect(await statusOf(ws)).toMatchObject({ status: 'checking' });
    expect(await verify(ws)).toBe('failed');
    expect(await connectionOf(ws)).toMatchObject({ verifiedAt: null, checkAttempts: 3, checkStatus: 403, checkError: 'MISSING_SCOPES' });
    expect(await statusOf(ws)).toMatchObject({ status: 'failing', last_failure: 'permission' });

    expect(await due(ws, later(5))).toBe(false);
    expect(await due(ws, later(31))).toBe(true);
    expect((await app.get(IntegrationAlertsService).troubled()).checks).toContainEqual(expect.objectContaining({ tenantId: ws.workspaceId, checkAttempts: 3, checkStatus: 403 }));

    const created = await lead(ws, { phone: '+14165550301', full_name: 'Ada Obi' });
    expect((await send(ws, created.id)).sent).toBe(1);
    expect((await connectionOf(ws)).verifiedAt).not.toBeNull();
    expect(await connectionOf(ws)).toMatchObject({ checkAttempts: 0, checkError: null });
    expect(await statusOf(ws)).toMatchObject({ status: 'running', last_failure: null });
  });

  it('keeps the proof when the same account is connected again and drops it for another account', async () => {
    const { ws, account } = await workspace('hsc-again');
    const proved = (await connectionOf(ws)).verifiedAt;
    hubspot.failCrm = { status: 502, times: 1 };
    await connect(ws, account);
    expect((await connectionOf(ws)).verifiedAt).toEqual(proved);

    hubspot.failCrm = { status: 502, times: 1 };
    await connect(ws, hubAccount(++hub));
    expect(await connectionOf(ws)).toMatchObject({ verifiedAt: null, checkAttempts: 1 });
    expect(await statusOf(ws)).toMatchObject({ status: 'checking' });
  });

  it('checks nothing for a workspace with no connection, or one that must be reconnected', async () => {
    const { ws } = await workspace('hsc-none', { connect: false, automations: [] });
    expect(await verify(ws)).toBe('not_connected');
    const { ws: lost } = await workspace('hsc-lost');
    await adminDb.integrationConnection.updateMany({ where: { tenantId: lost.workspaceId }, data: { status: 'needs_reconnect', verifiedAt: null } });
    const before = hubspot.requests.length;
    expect(await verify(lost)).toBe('not_connected');
    expect(hubspot.requests).toHaveLength(before);
    expect(await due(lost, later(60))).toBe(false);
  });
});

describe('the sends that did not go through, listed for the owner (15 Dec)', () => {
  async function failures(ws: TestWorkspace, sub = ws.sub): Promise<{ status: number; body: AutomationFailuresResponse }> {
    const res = await call('GET', '/automations/failures', await auth(sub, ws.workspaceId));
    return { status: res.status, body: res.body as unknown as AutomationFailuresResponse };
  }

  it('lists a failed send and an ambiguous one, newest first, with the lead and a kind of cause', async () => {
    const { ws, account } = await workspace('hsf-list');
    expect((await failures(ws)).body).toEqual({ items: [], more: false });

    const refused = await lead(ws, { phone: '+14165550311', full_name: 'Noor Haddad', email: 'noor@example.com' });
    hubspot.failCrm = { status: 403, times: 1, body: { category: 'MISSING_SCOPES', message: 'noor@example.com may not be written' } };
    expect((await send(ws, refused.id)).failed).toBe(1);

    hubspot.seedContact(account, { email: 'twin@example.com' });
    hubspot.seedContact(account, { email: 'twin@example.com' });
    const twin = await lead(ws, { phone: '+14165550312', email: 'twin@example.com' });
    expect((await send(ws, twin.id)).ambiguous).toBe(1);

    const sent = await lead(ws, { phone: '+14165550313', full_name: 'Ok Sent' });
    expect((await send(ws, sent.id)).sent).toBe(1);

    const { status, body } = await failures(ws);
    expect(status).toBe(200);
    expect(body.more).toBe(false);
    expect(body.items.map((i) => [i.status, i.kind, i.lead?.id])).toEqual([
      ['ambiguous', null, twin.id],
      ['failed', 'permission', refused.id],
    ]);
    expect(body.items[1]).toMatchObject({ automation_id: CREATED, event: 'lead.created', attempts: 1, lead: { name: 'Noor Haddad', phone: '+14165550311' } });
    expect(body.items[0]!.lead).toEqual({ id: twin.id, name: null, phone: '+14165550312' });
    // HubSpot's own words never reach the customer.
    expect(JSON.stringify(body)).not.toContain('may not be written');
    expect(JSON.stringify(body)).not.toContain('MISSING_SCOPES');
  });

  it('answers twenty at most and says there are more, leaves out old ones, and names no lead that was deleted', async () => {
    const { ws } = await workspace('hsf-many');
    const first = await lead(ws, { phone: '+14165550320', full_name: 'Gone Soon' });
    const [row] = await rows(ws);
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * MINUTE);
    await adminDb.integrationDelivery.update({ where: { id: row!.id }, data: { status: 'failed', reason: 'gave_up', attempts: 8, lastStatus: 503, settledAt: at(1) } });
    await adminDb.integrationDelivery.createMany({
      data: Array.from({ length: 21 }, (_, i) => ({
        tenantId: ws.workspaceId,
        provider: 'hubspot',
        automationId: CREATED,
        event: 'lead.created',
        leadId: first.id,
        dedupeKey: `${CREATED}:${first.id}:test:${i}`,
        status: 'failed',
        reason: 'rejected_400',
        attempts: 1,
        lastStatus: 400,
        // The last one is older than the seven days shown.
        settledAt: i === 20 ? at(8 * 24 * 60) : at(10 + i),
      })),
    });
    const { body } = await failures(ws);
    expect(body.items).toHaveLength(20);
    expect(body.more).toBe(true);
    expect(body.items[0]).toMatchObject({ kind: 'unreachable', attempts: 8, lead: { name: 'Gone Soon' } });
    expect(body.items[1]).toMatchObject({ kind: 'rejected' });

    const gone = await call('DELETE', `/leads/${first.id}`, await as(ws));
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect((await failures(ws)).body.items.every((i) => i.lead === null)).toBe(true);
  });

  it('is the owner’s and admin’s, and shows nothing of another workspace', async () => {
    const { ws } = await workspace('hsf-roles');
    const created = await lead(ws, { phone: '+14165550330', full_name: 'Pia Roles' });
    hubspot.failCrm = { status: 400, times: 2, body: { category: 'VALIDATION_ERROR' } };
    expect((await send(ws, created.id)).failed).toBe(1);

    const editor = await addMember(ws.workspaceId, 'hsf-editor', 'editor');
    expect((await failures(ws, editor.sub)).status).toBe(403);
    const admin = await addMember(ws.workspaceId, 'hsf-admin', 'admin');
    expect((await failures(ws, admin.sub)).body.items).toHaveLength(1);

    const { ws: other } = await workspace('hsf-other');
    expect((await failures(other)).body.items).toEqual([]);
  });
});

describe('what operations are told about sends that keep failing (15 Dec)', () => {
  it('counts a workspace once five sends are in trouble, with the last failed try, and leaves out sends that only expired', async () => {
    const { ws } = await workspace('hsa-count');
    const created = await lead(ws, { phone: '+14165550340', full_name: 'Private Person', email: 'private@example.com' });
    const base = { tenantId: ws.workspaceId, provider: 'hubspot', automationId: CREATED, event: 'lead.created', leadId: created.id };
    const now = new Date();
    const failed = (i: number, over: Record<string, unknown> = {}) => ({ ...base, dedupeKey: `${CREATED}:${created.id}:alert:${i}`, status: 'failed', reason: 'gave_up', attempts: 8, lastStep: 'create', lastStatus: 502, lastError: 'timeout', lastAttemptAt: new Date(now.getTime() - (10 - i) * MINUTE), settledAt: now, ...over });
    const mine = async () => (await app.get(IntegrationAlertsService).troubled()).sends.find((r) => r.tenant_id === ws.workspaceId);

    // Three failed, one waiting after three tries: four in trouble, with the pending row of the new lead not counted.
    await adminDb.integrationDelivery.createMany({
      data: [failed(1), failed(2), failed(3), { ...base, dedupeKey: `${CREATED}:${created.id}:alert:w`, status: 'pending', reason: 'unavailable', attempts: 3, lastStep: 'search', lastStatus: 429, lastError: 'RATE_LIMIT', lastAttemptAt: now }],
    });
    // An expired send and one from two days ago are not trouble of today.
    await adminDb.integrationDelivery.createMany({ data: [failed(4, { reason: 'expired' }), failed(5, { settledAt: new Date(now.getTime() - 2 * 24 * 60 * MINUTE) })] });
    expect(await mine()).toBeUndefined();

    await adminDb.integrationDelivery.createMany({ data: [failed(6)] });
    const found = await mine();
    expect(found).toEqual({ tenant_id: ws.workspaceId, provider: 'hubspot', sends: 5, failed: 4, last_step: 'search', last_status: 429, last_error: 'RATE_LIMIT' });
    expect(JSON.stringify(found)).not.toContain('private');
  });

  it('runs with the tick, which also hands unproved connections to the queue', async () => {
    hubspot.failCrm = { status: 502, times: 1 };
    const { ws } = await workspace('hsa-tick');
    await adminDb.integrationConnection.updateMany({ where: { tenantId: ws.workspaceId }, data: { checkedAt: new Date(Date.now() - 5 * MINUTE) } });
    const tick = await deliveries.enqueueDue();
    expect(tick.checks).toBeGreaterThanOrEqual(1);
    expect(await app.get(IntegrationAlertsService).evaluate()).toMatchObject({ troubled: expect.any(Number), alerted: expect.any(Number) });
  });
});

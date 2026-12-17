import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type FunnelResponse, HUBSPOT_IMPORT_PAGE, HUBSPOT_IMPORT_STALE_MS, HUBSPOT_SCOPES, type HubSpotImportStatus, type HubSpotListsResponse, type LeadDetail } from '@portal/schemas';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { HubSpotGateway, HubSpotImportService, IntegrationDeliveryService } from '../src/modules/integrations';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';
import { type FakeContact, type FakeHubSpotAccount, FakeHubSpot, hubAccount } from './hubspot-fixtures';

/*
 * ADR 0055, inbound: the contacts of one HubSpot list are brought in as leads. HubSpot is the
 * one thing substituted, at the HTTP boundary; the job is run by calling the service, as the
 * worker's handler does.
 *
 * The exit check is the first describe: a list's contacts become leads at the funnel's first
 * stage, with no consent to be called, each linked to its HubSpot contact.
 *
 * Needs Postgres, Redis and the seed (pnpm infra:up && pnpm db:deploy && pnpm db:seed).
 */

process.env.HUBSPOT_CLIENT_ID = 'test-hubspot-client';
process.env.HUBSPOT_CLIENT_SECRET = 'test-hubspot-secret';
process.env.HUBSPOT_REDIRECT_URI = 'https://api.test/integrations/hubspot/callback';
process.env.PORTAL_URL = 'https://app.test';

const CREATED = 'lead_created_hubspot_contact';

let h: D5Harness;
let app: NestFastifyApplication;
let hubspot: FakeHubSpot;
let imports: HubSpotImportService;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let hub = 48700000;
let phoneNo = 0;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  imports = app.get(HubSpotImportService);
  // A rate limit is waited out in place; the tests do not wait with it.
  (imports as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => undefined;
});

beforeEach(() => {
  hubspot = new FakeHubSpot();
  (app.get(HubSpotGateway) as unknown as { fetch: FakeHubSpot['fetch'] }).fetch = hubspot.fetch;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

const as = (ws: TestWorkspace) => auth(ws.sub, ws.workspaceId);
/** A real Toronto number nobody else in the run has. */
const phone = () => `+1416555${String(1000 + ++phoneNo).slice(-4)}`;

async function connect(ws: TestWorkspace, who: FakeHubSpotAccount): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/integrations/hubspot/connect', headers: await as(ws) });
  expect(res.statusCode, res.body).toBe(200);
  const state = new URL((res.json() as { url: string }).url).searchParams.get('state')!;
  const cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  const back = await app.inject({ method: 'GET', url: `/integrations/hubspot/callback?${new URLSearchParams({ state, code: hubspot.codeFor(who) }).toString()}`, headers: { cookie } });
  expect(String(back.headers.location)).toContain('hubspot=connected');
}

/** A workspace with Leads, a plan with integrations and a connected HubSpot account. No automation is on unless asked for. */
async function workspace(label: string, opts: { connect?: boolean; automations?: string[] } = {}): Promise<{ ws: TestWorkspace; account: FakeHubSpotAccount; funnel: FunnelResponse }> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'growth', country: 'CA' } });
  await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  const account = hubAccount(++hub);
  if (opts.connect !== false) await connect(ws, account);
  for (const id of opts.automations ?? []) expect((await call('PUT', `/automations/${id}`, await as(ws), { enabled: true })).status).toBe(200);
  const funnels = await call('GET', '/funnels', await as(ws));
  return { ws, account, funnel: (funnels.body.funnels as FunnelResponse[])[0]! };
}

const person = (account: FakeHubSpotAccount, properties: Record<string, string>): FakeContact => hubspot.seedContact(account, properties);

async function start(ws: TestWorkspace, listId: string, funnelId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return call('POST', '/integrations/hubspot/import', await as(ws), { list_id: listId, funnel_id: funnelId });
}

async function status(ws: TestWorkspace): Promise<HubSpotImportStatus> {
  const res = await call('GET', '/integrations/hubspot/import', await as(ws));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as unknown as HubSpotImportStatus;
}

/** Starts a run and carries it out, as the worker would. */
async function bringIn(ws: TestWorkspace, listId: string, funnelId: string, lastTry = false): Promise<HubSpotImportStatus> {
  const started = await start(ws, listId, funnelId);
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const run = (started.body as unknown as HubSpotImportStatus).run!;
  expect(run.status).toBe('running');
  await imports.run(ws.workspaceId, run.id, lastTry);
  return status(ws);
}

const leadsOf = (ws: TestWorkspace) => adminDb.lead.findMany({ where: { tenantId: ws.workspaceId, deletedAt: null }, include: { contact: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const linksOf = (ws: TestWorkspace) => adminDb.integrationLink.findMany({ where: { tenantId: ws.workspaceId } });
const NONE = { read: 0, created: 0, existing: 0, updated: 0, no_phone: 0, invalid_phone: 0, gone: 0 };

describe('exit check: the contacts of a HubSpot list become leads', () => {
  it('makes a lead per contact at the first stage, with no consent, linked to its contact', async () => {
    const { ws, account, funnel } = await workspace('hsi-exit');
    const maria = person(account, { firstname: 'Maria', lastname: 'de la Cruz', email: 'Maria@Example.com', phone: '+14165550301' });
    // No country code: read as a number of the workspace's country.
    const omar = person(account, { firstname: 'Omar', phone: '(647) 555-0302' });
    // Only a mobile number.
    const lin = person(account, { lastname: 'Lin', mobilephone: '+1 416 555 0303' });
    const list = hubspot.seedList(account, 'Spring open house', [maria, omar, lin]);

    const after = await bringIn(ws, list.id, funnel.id);

    expect(after.run).toMatchObject({
      status: 'done',
      stopped: null,
      failure: null,
      list: { id: list.id, name: 'Spring open house', size: 3 },
      funnel: { id: funnel.id, name: funnel.name },
      counts: { ...NONE, read: 3, created: 3 },
    });
    expect(after.run!.finished_at).not.toBeNull();

    const leads = await leadsOf(ws);
    expect(leads.map((l) => l.contact.phoneE164).sort()).toEqual(['+14165550301', '+14165550303', '+16475550302']);
    for (const lead of leads) expect(lead).toMatchObject({ funnelId: funnel.id, stageId: funnel.stages[0]!.id, status: 'open', source: 'hubspot', consentSource: 'none', consentAt: null, nextActionType: 'none' });
    expect(leads.find((l) => l.contact.phoneE164 === '+14165550301')!.contact).toMatchObject({ firstName: 'Maria', lastName: 'de la Cruz', email: 'maria@example.com' });

    const links = await linksOf(ws);
    expect(links.map((l) => l.externalId).sort()).toEqual([maria.id, omar.id, lin.id].sort());

    // Nothing may ring them, and nothing was written to HubSpot.
    expect(await adminDb.consentRecord.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
    expect(await adminDb.callQueue.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
    expect(hubspot.contactsOf(account).every((c) => c.updates === 0)).toBe(true);
    expect(hubspot.contactsOf(account)).toHaveLength(3);
  });

  it('shows on the lead as brought in from HubSpot, by the member who started it', async () => {
    const { ws, account, funnel } = await workspace('hsi-timeline');
    const list = hubspot.seedList(account, 'Walk-ins', [person(account, { firstname: 'Ada', phone: phone() })]);
    await bringIn(ws, list.id, funnel.id);

    const [lead] = await leadsOf(ws);
    const detail = (await call('GET', `/leads/${lead!.id}`, await as(ws))).body as unknown as LeadDetail;
    expect(detail.source).toBe('hubspot');
    const activity = await adminDb.leadActivity.findFirstOrThrow({ where: { leadId: lead!.id } });
    expect(activity).toMatchObject({ type: 'stage', actorType: 'user', actorUserId: ws.userId });
    expect(activity.payloadJson).toMatchObject({ decision: 'entry', via: 'hubspot_import', to_stage_id: funnel.stages[0]!.id });

    const audit = await adminDb.auditLog.findMany({ where: { tenantId: ws.workspaceId, action: { startsWith: 'integration.import_' } }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['integration.import_started', 'integration.import_finished']);
    expect(audit[1]!.metaJson).toMatchObject({ read: 1, created: 1, stopped: null });
  });
});

describe('who is left out', () => {
  it('skips a contact with no phone, with a number that is not real, and one HubSpot no longer has', async () => {
    const { ws, account, funnel } = await workspace('hsi-skips');
    const good = person(account, { firstname: 'Good', phone: phone() });
    const noPhone = person(account, { firstname: 'Email only', email: 'only@example.com' });
    const badPhone = person(account, { firstname: 'Typo', phone: '12345' });
    // The second number is the real one.
    const second = person(account, { firstname: 'Second', phone: 'ext 14', mobilephone: phone() });
    const deleted = person(account, { firstname: 'Deleted', phone: phone() });
    const list = hubspot.seedList(account, 'Mixed', [good, noPhone, badPhone, second, deleted]);
    hubspot.deleteContact(deleted.id);

    const after = await bringIn(ws, list.id, funnel.id);
    expect(after.run).toMatchObject({ status: 'done', counts: { read: 5, created: 2, existing: 0, no_phone: 1, invalid_phone: 1, gone: 1 } });
    expect((await leadsOf(ws)).map((l) => l.contact.firstName).sort()).toEqual(['Good', 'Second']);
  });

  it('leaves a person who already has a lead in the funnel as they are, and links them', async () => {
    const { ws, account, funnel } = await workspace('hsi-existing');
    const number = phone();
    const made = await call('POST', '/leads', await as(ws), { phone: number, full_name: 'Typed By Hand', consent_source: 'phone_optin', consent_evidence: 'Asked at the desk.' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const theirs = person(account, { firstname: 'Other', lastname: 'Name', email: 'new@example.com', phone: number });
    const list = hubspot.seedList(account, 'Overlap', [theirs, person(account, { firstname: 'New', phone: phone() })]);

    const after = await bringIn(ws, list.id, funnel.id);
    expect(after.run!.counts).toMatchObject({ read: 2, created: 1, existing: 1 });

    const leads = await leadsOf(ws);
    expect(leads).toHaveLength(2);
    const kept = leads.find((l) => l.id === (made.body as { id: string }).id)!;
    // The name typed by hand stays; the email they did not have is filled.
    expect(kept.contact).toMatchObject({ firstName: 'Typed', lastName: 'By Hand', email: 'new@example.com' });
    expect(kept.consentSource).toBe('phone_optin');
    expect((await linksOf(ws)).find((l) => l.leadId === kept.id)?.externalId).toBe(theirs.id);
  });

  it('brings nobody in twice: a second run of the same list makes no lead', async () => {
    const { ws, account, funnel } = await workspace('hsi-repeat');
    const first = [person(account, { firstname: 'One', phone: phone() }), person(account, { firstname: 'Two', phone: phone() })];
    const list = hubspot.seedList(account, 'Repeat', first);
    await bringIn(ws, list.id, funnel.id);

    // Someone joins the list in HubSpot afterwards.
    const late = person(account, { firstname: 'Late', phone: phone() });
    hubspot.lists.find((l) => l.id === list.id)!.members.push(late.id);

    const again = await bringIn(ws, list.id, funnel.id);
    expect(again.run!.counts).toMatchObject({ read: 3, created: 1, existing: 2 });
    expect(await leadsOf(ws)).toHaveLength(3);
  });

  it('does not bring back a person whose lead in the funnel was closed as lost', async () => {
    const { ws, account, funnel } = await workspace('hsi-lost');
    const list = hubspot.seedList(account, 'Lost', [person(account, { firstname: 'Gone', phone: phone() })]);
    await bringIn(ws, list.id, funnel.id);
    const [lead] = await leadsOf(ws);
    const lost = funnel.stages.find((s) => s.type === 'lost')!;
    expect((await call('PATCH', `/leads/${lead!.id}/stage`, await as(ws), { to_stage_id: lost.id, lost_reason: 'not_interested' })).status).toBe(200);

    const again = await bringIn(ws, list.id, funnel.id);
    expect(again.run!.counts).toMatchObject({ read: 1, created: 0, existing: 1 });
    expect(await leadsOf(ws)).toHaveLength(1);
  });

  it('counts two contacts with one phone number as one person', async () => {
    const { ws, account, funnel } = await workspace('hsi-same-phone');
    const number = phone();
    const list = hubspot.seedList(account, 'Household', [person(account, { firstname: 'First', phone: number }), person(account, { firstname: 'Second', phone: number })]);
    const after = await bringIn(ws, list.id, funnel.id);
    expect(after.run!.counts).toMatchObject({ read: 2, created: 1, existing: 1 });
    expect(await leadsOf(ws)).toHaveLength(1);
  });

  it('brings in a person on the do-not-call list, who stays on it', async () => {
    const { ws, account, funnel } = await workspace('hsi-dnc');
    const number = phone();
    await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: number, source: 'manual' } });
    const list = hubspot.seedList(account, 'With a refusal', [person(account, { firstname: 'Refused', phone: number })]);
    const after = await bringIn(ws, list.id, funnel.id);
    expect(after.run!.counts.created).toBe(1);
    expect(await adminDb.dncEntry.count({ where: { tenantId: ws.workspaceId, e164: number } })).toBe(1);
    const [lead] = await leadsOf(ws);
    expect(lead!.consentSource).toBe('none');
  });
});

describe('importing again fills what is empty and changes nothing else', () => {
  const fills = (leadId: string) => adminDb.leadActivity.findMany({ where: { leadId, type: 'field_update' }, orderBy: { createdAt: 'asc' } });

  it('fills an empty email and last name on a lead it brought in before, and counts it', async () => {
    const { ws, account, funnel } = await workspace('hsi-refill');
    const number = phone();
    const theirs = person(account, { firstname: 'Priya', phone: number });
    const list = hubspot.seedList(account, 'Refill', [theirs]);
    const first = await bringIn(ws, list.id, funnel.id);
    expect(first.run!.counts).toMatchObject({ created: 1, existing: 0, updated: 0 });

    // The contact gains details in HubSpot afterwards, and a first name we already hold changes there.
    Object.assign(theirs.properties, { firstname: 'Priyanka', lastname: 'Nair', email: 'priya@example.com' });
    const again = await bringIn(ws, list.id, funnel.id);
    expect(again.run!.counts).toMatchObject({ read: 1, created: 0, existing: 1, updated: 1 });

    const [lead] = await leadsOf(ws);
    expect(lead!.contact).toMatchObject({ firstName: 'Priya', lastName: 'Nair', email: 'priya@example.com', phoneE164: number });
    const rows = await fills(lead!.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payloadJson).toMatchObject({ via: 'hubspot_import', filled: ['last_name', 'email'] });
    // Field names only: no value from HubSpot is copied onto the timeline.
    expect(JSON.stringify(rows[0]!.payloadJson)).not.toContain('priya@example.com');

    // Nothing is empty any more: a third run fills and counts nothing.
    const third = await bringIn(ws, list.id, funnel.id);
    expect(third.run!.counts).toMatchObject({ existing: 1, updated: 0 });
    expect(await fills(lead!.id)).toHaveLength(1);
  });

  it('never overwrites what was typed or changed in Oraly: name, email, phone, stage, owner, tags, card fields, source', async () => {
    const { ws, account, funnel } = await workspace('hsi-keep');
    const number = phone();
    const theirs = person(account, { firstname: 'Sam', lastname: 'Okafor', email: 'sam@old.example', phone: number });
    const list = hubspot.seedList(account, 'Keep', [theirs]);
    await bringIn(ws, list.id, funnel.id);
    const [made] = await leadsOf(ws);
    const second = funnel.stages.filter((s) => s.type === 'open')[1]!;

    expect((await call('PATCH', `/leads/${made!.id}`, await as(ws), { first_name: 'Samuel', email: 'samuel@oraly.example', owner_user_id: ws.userId, tags: ['vip'], fields: { budget: '10k' } })).status).toBe(200);
    expect((await call('PATCH', `/leads/${made!.id}/stage`, await as(ws), { to_stage_id: second.id })).status).toBe(200);

    // HubSpot changes everything it holds, the phone included.
    Object.assign(theirs.properties, { firstname: 'Sammy', lastname: 'Changed', email: 'sam@new.example', phone: phone() });
    const again = await bringIn(ws, list.id, funnel.id);
    expect(again.run!.counts).toMatchObject({ created: 0, existing: 1, updated: 0 });

    const leads = await leadsOf(ws);
    expect(leads).toHaveLength(1);
    const kept = leads[0]!;
    expect(kept.contact).toMatchObject({ firstName: 'Samuel', lastName: 'Okafor', email: 'samuel@oraly.example', phoneE164: number });
    expect(kept).toMatchObject({ stageId: second.id, ownerUserId: ws.userId, tags: ['vip'], source: 'hubspot', deletedAt: null });
    expect(kept.fieldsJson).toMatchObject({ budget: { value: '10k', origin: 'manual' } });
  });

  it('fills a detail that was cleared in Oraly again', async () => {
    const { ws, account, funnel } = await workspace('hsi-cleared');
    const theirs = person(account, { firstname: 'Lee', email: 'lee@example.com', phone: phone() });
    const list = hubspot.seedList(account, 'Cleared', [theirs]);
    await bringIn(ws, list.id, funnel.id);
    const [made] = await leadsOf(ws);
    expect((await call('PATCH', `/leads/${made!.id}`, await as(ws), { email: null })).status).toBe(200);

    const again = await bringIn(ws, list.id, funnel.id);
    expect(again.run!.counts).toMatchObject({ existing: 1, updated: 1 });
    expect((await leadsOf(ws))[0]!.contact.email).toBe('lee@example.com');
  });

  it('leaves consent alone: none stays none, recorded stays recorded, removed stays removed', async () => {
    const { ws, account, funnel } = await workspace('hsi-consent-kept');
    const people = [1, 2, 3].map((n) => person(account, { firstname: `P${n}`, phone: phone() }));
    const list = hubspot.seedList(account, 'Consent', people);
    await bringIn(ws, list.id, funnel.id);
    const [none, recorded, removed] = await leadsOf(ws);
    const given = { source: 'written', given_by: 'P Two', given_at: '2026-12-10T15:30:00.000Z', evidence: 'Signed the form.' };
    expect((await call('POST', `/leads/${recorded!.id}/consent`, await as(ws), given)).status).toBe(200);
    expect((await call('POST', `/leads/${removed!.id}/consent`, await as(ws), given)).status).toBe(200);
    expect((await call('POST', `/leads/${removed!.id}/consent/withdraw`, await as(ws), {})).status).toBe(200);
    const before = await adminDb.consentRecord.count({ where: { tenantId: ws.workspaceId } });

    for (const p of people) Object.assign(p.properties, { lastname: 'Filled', email: `${p.id}@example.com` });
    const again = await bringIn(ws, list.id, funnel.id);
    expect(again.run!.counts).toMatchObject({ existing: 3, updated: 3 });

    const after = await leadsOf(ws);
    expect(after.find((l) => l.id === none!.id)).toMatchObject({ consentSource: 'none', consentAt: null });
    expect(after.find((l) => l.id === recorded!.id)).toMatchObject({ consentSource: 'written' });
    expect(after.find((l) => l.id === removed!.id)).toMatchObject({ consentSource: 'none', consentAt: null });
    expect(await adminDb.consentRecord.count({ where: { tenantId: ws.workspaceId } })).toBe(before);
    expect(await adminDb.callQueue.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });

  it('fills a lead made by hand and found by its phone number, and counts it once', async () => {
    const { ws, account, funnel } = await workspace('hsi-fill-by-phone');
    const number = phone();
    const made = await call('POST', '/leads', await as(ws), { phone: number, first_name: 'Typed' });
    expect(made.status).toBe(201);
    const list = hubspot.seedList(account, 'ByPhone', [person(account, { firstname: 'Other', lastname: 'Surname', email: 'found@example.com', phone: number })]);

    const after = await bringIn(ws, list.id, funnel.id);
    expect(after.run!.counts).toMatchObject({ created: 0, existing: 1, updated: 1 });
    const [lead] = await leadsOf(ws);
    expect(lead!.contact).toMatchObject({ firstName: 'Typed', lastName: 'Surname', email: 'found@example.com' });
    expect((await fills(lead!.id)).at(-1)!.payloadJson).toMatchObject({ filled: ['last_name', 'email'] });
  });

  it('counts nothing twice when a page is tried again', async () => {
    const { ws, account, funnel } = await workspace('hsi-fill-retry');
    const theirs = person(account, { firstname: 'Ana', phone: phone() });
    const list = hubspot.seedList(account, 'Retry fill', [theirs]);
    await bringIn(ws, list.id, funnel.id);
    theirs.properties.email = 'ana@example.com';

    const started = await start(ws, list.id, funnel.id);
    const run = (started.body as unknown as HubSpotImportStatus).run!;
    await imports.run(ws.workspaceId, run.id, false);
    // The queue delivers the job a second time after it finished.
    await imports.run(ws.workspaceId, run.id, false);
    const after = await status(ws);
    expect(after.run!.counts).toMatchObject({ read: 1, existing: 1, updated: 1 });
    const [lead] = await leadsOf(ws);
    expect(await fills(lead!.id)).toHaveLength(1);
  });
});

describe('a long list, the caps and the plan', () => {
  it('reads a list page by page and keeps its place between pages', async () => {
    const { ws, account, funnel } = await workspace('hsi-pages');
    const total = HUBSPOT_IMPORT_PAGE * 2 + 7;
    const people = Array.from({ length: total }, (_, i) => person(account, { firstname: `P${i}`, phone: phone() }));
    const list = hubspot.seedList(account, 'Long', people);

    const after = await bringIn(ws, list.id, funnel.id);
    expect(after.run).toMatchObject({ status: 'done', counts: { ...NONE, read: total, created: total } });
    expect(await leadsOf(ws)).toHaveLength(total);
    const pages = hubspot.crmRequests().filter((r) => r.url.includes('/memberships'));
    expect(pages).toHaveLength(3);
    expect(pages[1]!.url).toContain(`after=${HUBSPOT_IMPORT_PAGE}`);
  }, 60_000);

  it('stops at the plan\'s lead count and says so; the people it stopped at come in once there is room', async () => {
    const { ws, account, funnel } = await workspace('hsi-limit');
    const config = app.get(PlatformConfigService);
    const real = await config.leadLimitsFor(ws.workspaceId);
    const limit = vi.spyOn(config, 'leadLimitsFor').mockResolvedValue({ ...real, max_leads: 2 });
    const list = hubspot.seedList(account, 'Too many', [1, 2, 3, 4].map((i) => person(account, { firstname: `L${i}`, phone: phone() })));

    const after = await bringIn(ws, list.id, funnel.id);
    expect(after.run).toMatchObject({ status: 'done', stopped: 'plan_limit', counts: { ...NONE, read: 2, created: 2 } });
    expect(after.room).toBe(0);
    expect(await leadsOf(ws)).toHaveLength(2);

    // Full: a new run is refused before anything is read.
    const refused = await start(ws, list.id, funnel.id);
    expect(refused).toMatchObject({ status: 400, body: { code: 'PLAN_LIMIT' } });

    limit.mockResolvedValue({ ...real, max_leads: 10 });
    const again = await bringIn(ws, list.id, funnel.id);
    expect(again.run).toMatchObject({ status: 'done', stopped: null, counts: { ...NONE, read: 4, created: 2, existing: 2 } });
  });

  it('stops a run that is going when the plan no longer includes integrations', async () => {
    const { ws, account, funnel } = await workspace('hsi-downgrade');
    const list = hubspot.seedList(account, 'Downgrade', [person(account, { firstname: 'A', phone: phone() })]);
    const started = await start(ws, list.id, funnel.id);
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);

    expect(await imports.run(ws.workspaceId, (started.body as unknown as HubSpotImportStatus).run!.id)).toBe('failed');
    expect(await adminDb.integrationImport.findFirstOrThrow({ where: { tenantId: ws.workspaceId } })).toMatchObject({ status: 'failed', failure: 'not_in_plan', createdCount: 0 });
    expect(await leadsOf(ws)).toHaveLength(0);
  });
});

describe('when HubSpot does not answer', () => {
  it('waits out a rate limit and carries on', async () => {
    const { ws, account, funnel } = await workspace('hsi-429');
    const list = hubspot.seedList(account, 'Busy', [person(account, { firstname: 'A', phone: phone() })]);
    const started = await start(ws, list.id, funnel.id);
    hubspot.failCrm = { status: 429, times: 2, retryAfter: '1', body: { errorType: 'RATE_LIMIT', policyName: 'TEN_SECONDLY_ROLLING' } };
    expect(await imports.run(ws.workspaceId, (started.body as unknown as HubSpotImportStatus).run!.id)).toBe('finished');
    expect((await status(ws)).run).toMatchObject({ status: 'done', counts: { ...NONE, read: 1, created: 1 } });
  });

  it('throws for the queue to try again, and a later try reads nothing twice', async () => {
    const { ws, account, funnel } = await workspace('hsi-retry');
    const people = Array.from({ length: HUBSPOT_IMPORT_PAGE + 3 }, (_, i) => person(account, { firstname: `R${i}`, phone: phone() }));
    const list = hubspot.seedList(account, 'Flaky', people);
    const started = await start(ws, list.id, funnel.id);
    const id = (started.body as unknown as HubSpotImportStatus).run!.id;

    // The first page goes through; the second page's read is answered 500.
    const real = hubspot.fetch;
    let reads = 0;
    (app.get(HubSpotGateway) as unknown as { fetch: FakeHubSpot['fetch'] }).fetch = async (input, init) => {
      if (input.includes('/batch/read') && ++reads === 2) return new Response(JSON.stringify({ status: 'error' }), { status: 500 });
      return real(input, init);
    };
    await expect(imports.run(ws.workspaceId, id)).rejects.toThrow(/hubspot read failed/);
    expect((await status(ws)).run).toMatchObject({ status: 'running', counts: { ...NONE, read: HUBSPOT_IMPORT_PAGE, created: HUBSPOT_IMPORT_PAGE } });

    expect(await imports.run(ws.workspaceId, id)).toBe('finished');
    expect((await status(ws)).run).toMatchObject({ status: 'done', counts: { ...NONE, read: people.length, created: people.length } });
    expect(await leadsOf(ws)).toHaveLength(people.length);
  }, 60_000);

  it('closes the run as failed on the queue\'s last try, and keeps what came in', async () => {
    const { ws, account, funnel } = await workspace('hsi-gave-up');
    const list = hubspot.seedList(account, 'Down', [person(account, { firstname: 'A', phone: phone() })]);
    const started = await start(ws, list.id, funnel.id);
    hubspot.failCrm = { status: 503, times: 5 };
    expect(await imports.run(ws.workspaceId, (started.body as unknown as HubSpotImportStatus).run!.id, true)).toBe('failed');
    expect((await status(ws)).run).toMatchObject({ status: 'failed', failure: 'unreachable', counts: NONE });
    // A failed run does not hold the place: another can start.
    hubspot.failCrm = null;
    expect((await bringIn(ws, list.id, funnel.id)).run).toMatchObject({ status: 'done', counts: { ...NONE, read: 1, created: 1 } });
  });

  it('fails a run whose list was deleted in HubSpot, and one whose account was disconnected', async () => {
    const { ws, account, funnel } = await workspace('hsi-list-gone');
    const list = hubspot.seedList(account, 'Deleted', [person(account, { firstname: 'A', phone: phone() })]);
    const started = await start(ws, list.id, funnel.id);
    hubspot.deleteList(list.id);
    expect(await imports.run(ws.workspaceId, (started.body as unknown as HubSpotImportStatus).run!.id)).toBe('failed');
    expect((await status(ws)).run).toMatchObject({ status: 'failed', failure: 'list_gone' });

    const other = hubspot.seedList(account, 'Other', [person(account, { firstname: 'B', phone: phone() })]);
    const second = await start(ws, other.id, funnel.id);
    hubspot.uninstall(account);
    expect(await imports.run(ws.workspaceId, (second.body as unknown as HubSpotImportStatus).run!.id)).toBe('failed');
    const after = await status(ws);
    expect(after.run).toMatchObject({ status: 'failed', failure: 'not_connected' });
    expect(after.block).toBe('needs_reconnect');
  });
});

describe('with the "new lead" automation on', () => {
  it('sends the lead to the contact it came from, and makes no second contact', async () => {
    const { ws, account, funnel } = await workspace('hsi-outbound', { automations: [CREATED] });
    const theirs = person(account, { firstname: 'Maria', email: 'maria@example.com', phone: phone() });
    const list = hubspot.seedList(account, 'Round trip', [theirs]);
    await bringIn(ws, list.id, funnel.id);

    const [lead] = await leadsOf(ws);
    const [row] = await adminDb.integrationDelivery.findMany({ where: { tenantId: ws.workspaceId } });
    expect(row).toMatchObject({ status: 'pending', event: 'lead.created', leadId: lead!.id });
    expect(await app.get(IntegrationDeliveryService).sendForLead(ws.workspaceId, lead!.id)).toMatchObject({ sent: 1, failed: 0 });

    expect(hubspot.contactsOf(account)).toHaveLength(1);
    expect(hubspot.contactsOf(account)[0]!.properties).toMatchObject({ firstname: 'Maria', oraly_funnel: funnel.name, oraly_stage: funnel.stages[0]!.name });
    // No search was needed: the link named the contact.
    expect(hubspot.crmRequests().some((r) => r.url.endsWith('/contacts/search') && !r.body.includes('oraly.invalid'))).toBe(false);
  });
});

describe('the list picker', () => {
  it('answers the account\'s contact lists with their sizes, and searches by name', async () => {
    const { ws, account } = await workspace('hsi-lists');
    hubspot.seedList(account, 'Newsletter', [person(account, { phone: phone() }), person(account, { phone: phone() })]);
    hubspot.seedList(account, 'Trade show 2026', [], { processingType: 'DYNAMIC' });
    // A list of companies is not one we can bring in.
    hubspot.seedList(account, 'Target accounts', [], { objectTypeId: '0-2' });
    // Another account's list.
    hubspot.seedList(hubAccount(1), 'Not ours', []);

    const all = await call('GET', '/integrations/hubspot/lists', await as(ws));
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect((all.body as unknown as HubSpotListsResponse).items.map((l) => ({ name: l.name, kind: l.kind, size: l.size }))).toEqual([
      { name: 'Newsletter', kind: 'manual', size: 2 },
      { name: 'Trade show 2026', kind: 'dynamic', size: 0 },
    ]);
    expect(all.body.more).toBe(false);

    const found = await call('GET', '/integrations/hubspot/lists?query=trade', await as(ws));
    expect((found.body as unknown as HubSpotListsResponse).items.map((l) => l.name)).toEqual(['Trade show 2026']);
  });

  it('answers a HubSpot outage in our words', async () => {
    const { ws } = await workspace('hsi-lists-down');
    hubspot.failCrm = { status: 500, times: 1, body: { message: 'secret internals' } };
    const res = await call('GET', '/integrations/hubspot/lists', await as(ws));
    expect(res).toMatchObject({ status: 503, body: { code: 'UPSTREAM_UNAVAILABLE' } });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('what a request is refused for', () => {
  it('is for owners and admins only', async () => {
    const { ws, account, funnel } = await workspace('hsi-roles');
    const list = hubspot.seedList(account, 'Roles', [person(account, { phone: phone() })]);
    const body = { list_id: list.id, funnel_id: funnel.id };
    for (const role of ['editor', 'viewer'] as const) {
      const member = await addMember(ws.workspaceId, `hsi-roles-${role}`, role);
      const headers = await auth(member.sub, ws.workspaceId);
      expect((await call('GET', '/integrations/hubspot/lists', headers)).status).toBe(403);
      expect((await call('GET', '/integrations/hubspot/import', headers)).status).toBe(403);
      expect((await call('POST', '/integrations/hubspot/import', headers, body)).status).toBe(403);
    }
    const admin = await addMember(ws.workspaceId, 'hsi-roles-admin', 'admin');
    expect((await call('POST', '/integrations/hubspot/import', await auth(admin.sub, ws.workspaceId), body)).status).toBe(200);
  });

  it('needs a connected account that may read lists', async () => {
    const { ws, account, funnel } = await workspace('hsi-blocks', { connect: false });
    const body = { list_id: '701', funnel_id: funnel.id };
    expect((await status(ws)).block).toBe('not_connected');
    expect((await call('POST', '/integrations/hubspot/import', await as(ws), body)).body.code).toBe('INTEGRATION_NOT_CONNECTED');
    expect((await call('GET', '/integrations/hubspot/lists', await as(ws))).body.code).toBe('INTEGRATION_NOT_CONNECTED');

    // Connected before the lists permission was asked for.
    await connect(ws, account);
    await adminDb.integrationConnection.updateMany({ where: { tenantId: ws.workspaceId }, data: { scopes: HUBSPOT_SCOPES.filter((s) => s !== 'crm.lists.read') } });
    expect((await status(ws)).block).toBe('permission_missing');
    expect(await call('POST', '/integrations/hubspot/import', await as(ws), body)).toMatchObject({ status: 409, body: { code: 'INTEGRATION_PERMISSION_MISSING' } });
    expect((await call('GET', '/integrations/hubspot/lists', await as(ws))).body.code).toBe('INTEGRATION_PERMISSION_MISSING');

    await adminDb.integrationConnection.updateMany({ where: { tenantId: ws.workspaceId }, data: { scopes: [...HUBSPOT_SCOPES], status: 'needs_reconnect' } });
    expect((await status(ws)).block).toBe('needs_reconnect');
    expect((await call('POST', '/integrations/hubspot/import', await as(ws), body)).body.code).toBe('INTEGRATION_RECONNECT_REQUIRED');
    expect(hubspot.crmRequests().filter((r) => r.url.includes('/crm/lists/'))).toHaveLength(0);
  });

  it('needs Leads and a plan with integrations', async () => {
    const { ws, account, funnel } = await workspace('hsi-plan');
    const list = hubspot.seedList(account, 'Plan', [person(account, { phone: phone() })]);
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    expect((await start(ws, list.id, funnel.id)).body.code).toBe('INTEGRATION_NOT_IN_PLAN');
    expect((await call('GET', '/integrations/hubspot/lists', await as(ws))).body.code).toBe('INTEGRATION_NOT_IN_PLAN');

    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'growth' } });
    await adminDb.tenantOverride.updateMany({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: false } } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    expect((await start(ws, list.id, funnel.id)).body.code).toBe('LEADS_DISABLED');
    expect(await adminDb.integrationImport.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });

  it('refuses a list HubSpot does not have, a funnel that is not this workspace\'s, and a malformed request', async () => {
    const { ws, account, funnel } = await workspace('hsi-invalid');
    const other = await workspace('hsi-invalid-other');
    const list = hubspot.seedList(account, 'Mine', [person(account, { phone: phone() })]);
    const theirs = hubspot.seedList(other.account, 'Theirs', [person(other.account, { phone: phone() })]);

    expect(await start(ws, '999999', funnel.id)).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', fields: [{ field: 'list_id' }] } });
    // Another account's list id is unknown to this account.
    expect(await start(ws, theirs.id, funnel.id)).toMatchObject({ status: 422, body: { fields: [{ field: 'list_id' }] } });
    expect(await start(ws, list.id, other.funnel.id)).toMatchObject({ status: 422, body: { fields: [{ field: 'funnel_id' }] } });
    expect((await start(ws, 'abc; drop', funnel.id)).status).toBe(422);
    expect((await call('POST', '/integrations/hubspot/import', await as(ws), {})).status).toBe(422);
    expect(await adminDb.integrationImport.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });

  it('runs one at a time, and takes over from a run that stopped moving', async () => {
    const { ws, account, funnel } = await workspace('hsi-one');
    const list = hubspot.seedList(account, 'One', [person(account, { firstname: 'A', phone: phone() })]);
    const first = await start(ws, list.id, funnel.id);
    expect(first.status).toBe(200);
    const firstId = (first.body as unknown as HubSpotImportStatus).run!.id;
    expect(await start(ws, list.id, funnel.id)).toMatchObject({ status: 409, body: { code: 'IMPORT_IN_PROGRESS' } });

    // Its worker died a while ago.
    await adminDb.$executeRaw`UPDATE integration_imports SET updated_at = ${new Date(Date.now() - HUBSPOT_IMPORT_STALE_MS - 1000)} WHERE id = ${firstId}::uuid`;
    const second = await start(ws, list.id, funnel.id);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(await adminDb.integrationImport.findUniqueOrThrow({ where: { id: firstId } })).toMatchObject({ status: 'failed', failure: 'interrupted' });

    // The old job, should it ever wake, touches nothing.
    expect(await imports.run(ws.workspaceId, firstId)).toBe('not_running');
    expect(await leadsOf(ws)).toHaveLength(0);
  });

  it('shows a workspace only its own run', async () => {
    const mine = await workspace('hsi-iso-a');
    const theirs = await workspace('hsi-iso-b');
    const list = hubspot.seedList(mine.account, 'Mine', [person(mine.account, { firstname: 'A', phone: phone() })]);
    const after = await bringIn(mine.ws, list.id, mine.funnel.id);
    expect(after.run!.counts.created).toBe(1);

    expect((await status(theirs.ws)).run).toBeNull();
    expect(await leadsOf(theirs.ws)).toHaveLength(0);
    // Another workspace cannot carry out this run.
    expect(await imports.run(theirs.ws.workspaceId, after.run!.id)).toBe('not_running');
  });
});

import { type Prisma, adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FunnelResponse, LeadDetail, PlanTier } from '@portal/schemas';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { StuckLeadsService } from '../src/modules/leads';
import { type D5Harness, type TestWorkspace, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * The hourly stuck detector (CRM §5.7, §14.5, ADR 0053 §12): each of the three rules, each
 * playbook action, a second run that does nothing, the plan asked as the job runs, a
 * workspace with Leads off, and the flag cleared by a move.
 *
 * `detect()` crosses every workspace in the database, so each test reads its own rows and
 * never the tick's totals. Needs Postgres, Redis and the seed.
 */

let h: D5Harness;
let app: NestFastifyApplication;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let detector: StuckLeadsService;

const DAY_MS = 86_400_000;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  detector = app.get(StuckLeadsService);
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

async function workspace(label: string, planTier: PlanTier = 'pro'): Promise<TestWorkspace> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier } });
  await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  return ws;
}

const as = (ws: TestWorkspace) => auth(ws.sub, ws.workspaceId);

async function defaultFunnel(ws: TestWorkspace): Promise<FunnelResponse> {
  const res = await call('GET', '/funnels', await as(ws));
  expect(res.status).toBe(200);
  return (res.body.funnels as FunnelResponse[])[0]!;
}

const stage = (funnel: FunnelResponse, key: string) => funnel.stages.find((s) => s.key === key)!;

/** A lead put at a stage as if it had been there for `days` with `touches` conversations. */
async function leadAt(ws: TestWorkspace, funnel: FunnelResponse, key: string, phone: string, at: { days?: number; touches?: number; fields?: Record<string, unknown> } = {}): Promise<string> {
  const res = await call('POST', '/leads', await as(ws), { phone, full_name: 'Maria Lopez' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = (res.body as unknown as LeadDetail).id;
  await adminDb.lead.update({
    where: { id },
    data: {
      stageId: stage(funnel, key).id,
      enteredStageAt: new Date(Date.now() - (at.days ?? 0) * DAY_MS),
      touchesInStage: at.touches ?? 0,
      ...(at.fields ? { fieldsJson: Object.fromEntries(Object.entries(at.fields).map(([k, value]) => [k, { value, origin: 'manual', confirmed: true }])) as Prisma.InputJsonValue } : {}),
    },
  });
  return id;
}

const row = (id: string) => adminDb.lead.findUniqueOrThrow({ where: { id } });
const stuckActivities = (id: string) => adminDb.leadActivity.findMany({ where: { leadId: id, type: 'stuck' } });
const playbook = (stageId: string, value: Record<string, unknown>) => adminDb.stage.update({ where: { id: stageId }, data: { stuckPlaybookJson: value as Prisma.InputJsonValue } });

describe('the three rules (CRM §5.7)', () => {
  it('flags a lead that sat at a stage for the funnel’s days, with no blocker invented', async () => {
    const ws = await workspace('stuck-days');
    const funnel = await defaultFunnel(ws);
    const old = await leadAt(ws, funnel, 'new', '+14165550201', { days: 6 });
    const fresh = await leadAt(ws, funnel, 'new', '+14165550202', { days: 4 });
    await detector.detect();

    const flagged = await row(old);
    expect(flagged).toMatchObject({ stuck: true, stuckBlocker: null, stuckActionTaken: 'none', status: 'open' });
    expect(flagged.stuckSince).not.toBeNull();
    const [activity] = await stuckActivities(old);
    expect(activity!.payloadJson).toMatchObject({ reason: 'days', days: 6, field: null, action: 'none' });
    expect(await row(fresh)).toMatchObject({ stuck: false, stuckSince: null });
  });

  it('flags a lead spoken to twice at one stage, and names the required field still unknown', async () => {
    const ws = await workspace('stuck-touches');
    const funnel = await defaultFunnel(ws);
    // Contacted needs `right_person` and `need`; this lead gave both and still did not move on.
    const complete = await leadAt(ws, funnel, 'contacted', '+14165550203', { touches: 2, fields: { right_person: true, need: 'A new kitchen' } });
    const missing = await leadAt(ws, funnel, 'contacted', '+14165550204', { touches: 2, fields: { right_person: true } });
    const once = await leadAt(ws, funnel, 'contacted', '+14165550205', { touches: 1 });
    await detector.detect();

    expect(await row(complete)).toMatchObject({ stuck: true, stuckBlocker: null });
    expect((await stuckActivities(complete))[0]!.payloadJson).toMatchObject({ reason: 'touches' });
    expect(await row(missing)).toMatchObject({ stuck: true, stuckBlocker: 'missing_field:need' });
    expect((await stuckActivities(missing))[0]!.payloadJson).toMatchObject({ reason: 'missing_field', field: 'need' });
    expect((await row(once)).stuck).toBe(false);
  });

  it('uses the stage’s own days over the funnel’s', async () => {
    const ws = await workspace('stuck-stage-days');
    const funnel = await defaultFunnel(ws);
    await adminDb.stage.update({ where: { id: stage(funnel, 'qualified').id }, data: { stuckDays: 2 } });
    const id = await leadAt(ws, funnel, 'qualified', '+14165550206', { days: 3 });
    await detector.detect();
    expect((await row(id)).stuck).toBe(true);
  });
});

describe('the stuck playbook runs once, as the flag is raised', () => {
  it('task: one task for the owner, titled from the template, and none on a second run', async () => {
    const ws = await workspace('stuck-task');
    const funnel = await defaultFunnel(ws);
    // Reached ships with "Call {{lead_name}} yourself: stuck at {{stage}} on {{blocker}}".
    const id = await leadAt(ws, funnel, 'reached', '+14165550207', { touches: 2, fields: { timeline: 'March' } });
    await detector.detect();
    await detector.detect();

    const tasks = await adminDb.leadTask.findMany({ where: { leadId: id } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ origin: 'stuck', title: 'Call Maria Lopez yourself: stuck at Reached on no budget yet' });
    expect(await row(id)).toMatchObject({ stuck: true, stuckActionTaken: 'task', nextActionType: 'task', stuckBlocker: 'missing_field:budget' });
    expect(await stuckActivities(id)).toHaveLength(1);
  });

  it('task: a lead stuck on days alone gets a title with no blocker in it', async () => {
    const ws = await workspace('stuck-task-days');
    const funnel = await defaultFunnel(ws);
    const id = await leadAt(ws, funnel, 'reached', '+14165550208', { days: 9 });
    await detector.detect();
    const [task] = await adminDb.leadTask.findMany({ where: { leadId: id } });
    expect(task!.title).toBe('Call Maria Lopez yourself: stuck at Reached');
  });

  it('mark_lost: moves the lead to Lost as `other`, says why in the history, and cancels its queued calls', async () => {
    const ws = await workspace('stuck-lost');
    const funnel = await defaultFunnel(ws);
    await playbook(stage(funnel, 'new').id, { action: 'mark_lost' });
    const id = await leadAt(ws, funnel, 'new', '+14165550209', { days: 8, touches: 1 });
    await adminDb.callQueue.create({ data: { tenantId: ws.workspaceId, leadId: id, dueAt: new Date() } });
    await detector.detect();

    const lost = await row(id);
    expect(lost).toMatchObject({ status: 'lost', lostReason: 'other', stageId: stage(funnel, 'lost').id, stuck: false, stuckSince: null, nextActionType: 'none' });
    const history = await adminDb.stageHistory.findFirstOrThrow({ where: { leadId: id, decision: 'lost' } });
    expect(history).toMatchObject({ actorType: 'system', lostReason: 'other', reason: 'Stuck: 8 days at this stage', fromStageId: stage(funnel, 'new').id });
    expect((await stuckActivities(id))[0]!.payloadJson).toMatchObject({ action: 'mark_lost', reason: 'days' });
    expect(await adminDb.callQueue.findMany({ where: { leadId: id }, select: { state: true } })).toEqual([{ state: 'cancelled' }]);
  });

  it('mark_lost: a lead nobody has spoken to at the stage is flagged and stays open', async () => {
    const ws = await workspace('stuck-lost-quiet');
    const funnel = await defaultFunnel(ws);
    await playbook(stage(funnel, 'new').id, { action: 'mark_lost' });
    const id = await leadAt(ws, funnel, 'new', '+14165550221', { days: 8 });
    await detector.detect();

    expect(await row(id)).toMatchObject({ status: 'open', lostReason: null, stageId: stage(funnel, 'new').id, stuck: true, stuckActionTaken: 'none' });
    expect(await adminDb.stageHistory.count({ where: { leadId: id, decision: 'lost' } })).toBe(0);
    expect((await stuckActivities(id))[0]!.payloadJson).toMatchObject({ action: 'none', mark_lost_withheld: 'no_conversation' });
  });

  it('mark_lost: a lead a person placed by hand is flagged and stays open', async () => {
    const ws = await workspace('stuck-lost-held');
    const funnel = await defaultFunnel(ws);
    await playbook(stage(funnel, 'new').id, { action: 'mark_lost' });
    const id = await leadAt(ws, funnel, 'new', '+14165550222', { days: 8, touches: 1 });
    await adminDb.lead.update({ where: { id }, data: { manualHold: true } });
    await detector.detect();

    expect(await row(id)).toMatchObject({ status: 'open', stageId: stage(funnel, 'new').id, stuck: true, stuckActionTaken: 'none' });
    expect((await stuckActivities(id))[0]!.payloadJson).toMatchObject({ action: 'none', mark_lost_withheld: 'manual_hold' });
  });

  it('retry_alternate: keeps the approach as a note and queues no call', async () => {
    const ws = await workspace('stuck-retry');
    const funnel = await defaultFunnel(ws);
    const id = await leadAt(ws, funnel, 'contacted', '+14165550210', { days: 6 });
    await detector.detect();
    expect(await row(id)).toMatchObject({ stuck: true, stuckActionTaken: 'retry_alternate' });
    expect((await stuckActivities(id))[0]!.payloadJson).toMatchObject({ action: 'retry_alternate', alternate_approach: 'Ask for two minutes to answer one quick question.' });
    expect(await adminDb.callQueue.count({ where: { leadId: id } })).toBe(0);
  });

  it('handoff: keeps the date on a plan with hand-off rules and makes no lead', async () => {
    const ws = await workspace('stuck-handoff', 'growth');
    const funnel = await defaultFunnel(ws);
    const second = await call('POST', '/funnels', await as(ws), { template_id: 'quote' });
    expect(second.status).toBe(201);
    const target = (second.body as unknown as FunnelResponse).id;
    await playbook(stage(funnel, 'qualified').id, { action: 'handoff', handoff_funnel_id: target, after_days: 3 });
    const id = await leadAt(ws, funnel, 'qualified', '+14165550211', { days: 8 });
    const before = Date.now();
    await detector.detect();

    const lead = await row(id);
    expect(lead).toMatchObject({ stuck: true, stuckActionTaken: 'handoff_scheduled', nextActionType: 'handoff' });
    expect(lead.nextActionAt!.getTime()).toBeGreaterThanOrEqual(before + 3 * DAY_MS - 1000);
    expect((await stuckActivities(id))[0]!.payloadJson).toMatchObject({ action: 'handoff_scheduled', handoff_funnel_id: target });
    expect(await adminDb.lead.count({ where: { tenantId: ws.workspaceId, funnelId: target } })).toBe(0);
  });

  it('handoff: on a plan without hand-off rules the lead is flagged and nothing is scheduled', async () => {
    const ws = await workspace('stuck-handoff-starter', 'pro');
    const funnel = await defaultFunnel(ws);
    const second = await call('POST', '/funnels', await as(ws), { template_id: 'quote' });
    const target = (second.body as unknown as FunnelResponse).id;
    await playbook(stage(funnel, 'qualified').id, { action: 'handoff', handoff_funnel_id: target, after_days: 0 });
    // The workspace moves down to Starter after the rule was saved: the job asks the plan as it runs.
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    const id = await leadAt(ws, funnel, 'qualified', '+14165550212', { days: 8 });
    await detector.detect();
    expect(await row(id)).toMatchObject({ stuck: true, stuckActionTaken: 'handoff_not_in_plan', nextActionType: 'none', nextActionAt: null });
  });
});

describe('what the detector leaves alone', () => {
  it('skips a workspace whose Leads is switched off', async () => {
    const ws = await workspace('stuck-flag-off');
    const funnel = await defaultFunnel(ws);
    const id = await leadAt(ws, funnel, 'new', '+14165550213', { days: 30 });
    await adminDb.tenantOverride.update({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: false } } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    await detector.detect();
    expect((await row(id)).stuck).toBe(false);
    expect(await stuckActivities(id)).toHaveLength(0);
  });

  it('skips parked, closed and deleted leads', async () => {
    const ws = await workspace('stuck-skipped');
    const funnel = await defaultFunnel(ws);
    const parked = await leadAt(ws, funnel, 'new', '+14165550214', { days: 30 });
    const deleted = await leadAt(ws, funnel, 'new', '+14165550215', { days: 30 });
    const won = await leadAt(ws, funnel, 'won', '+14165550216', { days: 30 });
    await adminDb.lead.update({ where: { id: parked }, data: { status: 'unreachable' } });
    await adminDb.lead.update({ where: { id: deleted }, data: { deletedAt: new Date() } });
    await adminDb.lead.update({ where: { id: won }, data: { status: 'won' } });
    await detector.detect();
    for (const id of [parked, deleted, won]) expect((await row(id)).stuck, id).toBe(false);
  });
});

describe('the bell and the flag afterwards', () => {
  it('one bell row for the workspace however many leads were flagged, and none on a second run', async () => {
    const ws = await workspace('stuck-alert');
    const funnel = await defaultFunnel(ws);
    await leadAt(ws, funnel, 'new', '+14165550217', { days: 6 });
    await leadAt(ws, funnel, 'new', '+14165550218', { days: 7 });
    const now = new Date();
    await detector.detect(now);
    await detector.detect(now);

    const rows = await adminDb.notification.findMany({ where: { tenantId: ws.workspaceId, dedupeKey: { startsWith: 'leads_stuck:' } } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payloadJson).toMatchObject({ count: 2 });
  });

  it('a move by hand clears the flag, and the lead can be flagged again at its new stage', async () => {
    const ws = await workspace('stuck-cleared');
    const funnel = await defaultFunnel(ws);
    const id = await leadAt(ws, funnel, 'new', '+14165550219', { days: 6 });
    await detector.detect();
    expect((await row(id)).stuck).toBe(true);

    const moved = await call('PATCH', `/leads/${id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'qualified').id });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await row(id)).toMatchObject({ stuck: false, stuckSince: null });
    await detector.detect();
    expect((await row(id)).stuck).toBe(false);

    await adminDb.lead.update({ where: { id }, data: { enteredStageAt: new Date(Date.now() - 6 * DAY_MS) } });
    await detector.detect();
    expect((await row(id)).stuck).toBe(true);
    expect(await stuckActivities(id)).toHaveLength(2);
  });

  it('a workspace that cannot be read does not cost the others their tick', async () => {
    const broken = await workspace('stuck-broken');
    const fine = await workspace('stuck-fine');
    const brokenId = await leadAt(broken, await defaultFunnel(broken), 'new', '+14165550223', { days: 8 });
    const fineId = await leadAt(fine, await defaultFunnel(fine), 'new', '+14165550224', { days: 8 });
    const config = app.get(PlatformConfigService);
    const real = config.flagsFor.bind(config);
    const spy = vi.spyOn(config, 'flagsFor').mockImplementation((id: string) => (id === broken.workspaceId ? Promise.reject(new Error('flags unreadable')) : real(id)));
    try {
      await detector.detect();
    } finally {
      spy.mockRestore();
    }
    expect((await row(fineId)).stuck).toBe(true);
    expect((await row(brokenId)).stuck).toBe(false);
  });

  it('leaves another workspace’s fresh leads untouched', async () => {
    const stuck = await workspace('stuck-a');
    const other = await workspace('stuck-b');
    const fa = await defaultFunnel(stuck);
    const fb = await defaultFunnel(other);
    const a = await leadAt(stuck, fa, 'new', '+14165550220', { days: 6 });
    const b = await leadAt(other, fb, 'new', '+14165550220', { days: 1 });
    await detector.detect();
    expect((await row(a)).stuck).toBe(true);
    expect((await row(b)).stuck).toBe(false);
    expect(await adminDb.notification.count({ where: { tenantId: other.workspaceId, dedupeKey: { startsWith: 'leads_stuck:' } } })).toBe(0);
  });
});

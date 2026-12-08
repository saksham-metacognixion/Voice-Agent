import { type Prisma, adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FunnelResponse, LeadDetail, PlanTier } from '@portal/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { LeadRulesService, StuckLeadsService } from '../src/modules/leads';
import { type D5Harness, type TestWorkspace, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * The hourly `time-rules` and the daily `handoffs` jobs (CRM §5.4, §5.5, §5.7, §14.5,
 * ADR 0053 §15): a rule runs once per lead and date, the plan is asked as the job runs,
 * a hand-off makes one linked lead and never one for a do-not-call person.
 *
 * Both jobs cross every workspace in the database, so each test reads its own rows and
 * never the tick's totals. Needs Postgres, Redis and the seed.
 */

let h: D5Harness;
let app: NestFastifyApplication;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let rules: LeadRulesService;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  rules = app.get(LeadRulesService);
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

async function workspace(label: string, planTier: PlanTier = 'growth'): Promise<TestWorkspace> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier, timezone: 'America/Toronto' } });
  await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  return ws;
}

async function setPlan(ws: TestWorkspace, planTier: PlanTier): Promise<void> {
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
}

const as = (ws: TestWorkspace) => auth(ws.sub, ws.workspaceId);

async function defaultFunnel(ws: TestWorkspace): Promise<FunnelResponse> {
  const res = await call('GET', '/funnels', await as(ws));
  expect(res.status).toBe(200);
  return (res.body.funnels as FunnelResponse[])[0]!;
}

async function secondFunnel(ws: TestWorkspace): Promise<FunnelResponse> {
  const res = await call('POST', '/funnels', await as(ws), { template_id: 'quote' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as unknown as FunnelResponse;
}

const stage = (funnel: FunnelResponse, key: string) => funnel.stages.find((s) => s.key === key)!;
const terminal = (funnel: FunnelResponse, type: 'won' | 'lost') => funnel.stages.find((s) => s.type === type)!;

async function lead(ws: TestWorkspace, phone: string): Promise<string> {
  const res = await call('POST', '/leads', await as(ws), { phone, full_name: 'Maria Lopez' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as unknown as LeadDetail).id;
}

/** A lead put at an open stage with card fields, as a call or a person would have left it. */
async function leadAt(ws: TestWorkspace, funnel: FunnelResponse, key: string, phone: string, fields: Record<string, unknown> = {}): Promise<string> {
  const id = await lead(ws, phone);
  await adminDb.lead.update({
    where: { id },
    data: { stageId: stage(funnel, key).id, fieldsJson: Object.fromEntries(Object.entries(fields).map(([k, value]) => [k, { value, origin: 'manual', confirmed: true }])) as Prisma.InputJsonValue },
  });
  return id;
}

/** A lead closed as lost `days` ago. */
async function lostLead(ws: TestWorkspace, funnel: FunnelResponse, phone: string, lostReason: string, days: number): Promise<string> {
  const id = await lead(ws, phone);
  await adminDb.lead.update({ where: { id }, data: { stageId: terminal(funnel, 'lost').id, status: 'lost', lostReason, enteredStageAt: new Date(Date.now() - days * DAY_MS) } });
  return id;
}

const row = (id: string) => adminDb.lead.findUniqueOrThrow({ where: { id } });
const successors = (id: string) => adminDb.lead.findMany({ where: { previousLeadId: id } });
const timeRule = (stageId: string, value: Record<string, unknown> | null) => adminDb.stage.update({ where: { id: stageId }, data: { timeRuleJson: (value ?? undefined) as Prisma.InputJsonValue } });
const handoffRules = (funnelId: string, value: unknown[]) => adminDb.funnel.update({ where: { id: funnelId }, data: { handoffRulesJson: value as Prisma.InputJsonValue } });
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe('time rules (CRM §5.4)', () => {
  it('task: one task once the field’s time plus the hours has passed, and none on a second run', async () => {
    const ws = await workspace('time-task');
    const funnel = await defaultFunnel(ws);
    // Appointment ships with the no-show rule: a task 2 h after `appointment_time`.
    const due = await leadAt(ws, funnel, 'appointment', '+14165550301', { appointment_time: ago(3 * HOUR_MS) });
    const early = await leadAt(ws, funnel, 'appointment', '+14165550302', { appointment_time: ago(1 * HOUR_MS) });
    const words = await leadAt(ws, funnel, 'appointment', '+14165550303', { appointment_time: 'Friday at three' });
    await rules.runTimeRules();
    await rules.runTimeRules();

    const tasks = await adminDb.leadTask.findMany({ where: { leadId: due } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ origin: 'time_rule', status: 'open' });
    expect(tasks[0]!.title).toContain('Maria Lopez');
    expect(await row(due)).toMatchObject({ nextActionType: 'task', stageId: stage(funnel, 'appointment').id });
    const activities = await adminDb.leadActivity.findMany({ where: { leadId: due, type: 'task' } });
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ actorType: 'system' });
    expect(activities[0]!.payloadJson).toMatchObject({ origin: 'time_rule', field: 'appointment_time', after_hours: 2 });

    expect(await adminDb.leadTask.count({ where: { leadId: { in: [early, words] } } })).toBe(0);
  });

  it('task: a new date on the card is a new task', async () => {
    const ws = await workspace('time-task-rebooked');
    const funnel = await defaultFunnel(ws);
    const id = await leadAt(ws, funnel, 'appointment', '+14165550304', { appointment_time: ago(30 * HOUR_MS) });
    await rules.runTimeRules();
    await adminDb.lead.update({ where: { id }, data: { fieldsJson: { appointment_time: { value: ago(4 * HOUR_MS), origin: 'manual', confirmed: true } } } });
    await rules.runTimeRules();
    expect(await adminDb.leadTask.count({ where: { leadId: id, origin: 'time_rule' } })).toBe(2);
  });

  it('move: the lead goes to the named open stage with a history row, once', async () => {
    const ws = await workspace('time-move');
    const funnel = await defaultFunnel(ws);
    const from = stage(funnel, 'qualified');
    const to = stage(funnel, 'reached');
    await timeRule(from.id, { field: 'preferred_time', after_hours: 24, action: 'move', to_stage_key: 'reached' });
    const id = await leadAt(ws, funnel, 'qualified', '+14165550305', { preferred_time: '2026-01-05' });
    await adminDb.lead.update({ where: { id }, data: { stuck: true, stuckSince: new Date(), touchesInStage: 3 } });
    await rules.runTimeRules();

    expect(await row(id)).toMatchObject({ stageId: to.id, status: 'open', stuck: false, stuckSince: null, touchesInStage: 0 });
    const history = await adminDb.stageHistory.findMany({ where: { leadId: id, decision: 'time_rule' } });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ fromStageId: from.id, toStageId: to.id, actorType: 'system' });

    // Put back by hand with the same date on the card: the rule has had its turn for that date.
    await adminDb.lead.update({ where: { id }, data: { stageId: from.id } });
    await rules.runTimeRules();
    expect((await row(id)).stageId).toBe(from.id);
    expect(await adminDb.stageHistory.count({ where: { leadId: id, decision: 'time_rule' } })).toBe(1);
  });

  it('move: never to Won or Lost, and never to a stage the funnel no longer has', async () => {
    const ws = await workspace('time-move-terminal');
    const funnel = await defaultFunnel(ws);
    await timeRule(stage(funnel, 'qualified').id, { field: 'preferred_time', after_hours: 0, action: 'move', to_stage_key: terminal(funnel, 'lost').key });
    await timeRule(stage(funnel, 'reached').id, { field: 'timeline', after_hours: 0, action: 'move', to_stage_key: 'no_such_stage' });
    const a = await leadAt(ws, funnel, 'qualified', '+14165550306', { preferred_time: '2026-01-05' });
    const b = await leadAt(ws, funnel, 'reached', '+14165550307', { timeline: '2026-01-05' });
    await rules.runTimeRules();
    expect(await row(a)).toMatchObject({ stageId: stage(funnel, 'qualified').id, status: 'open' });
    expect((await row(b)).stageId).toBe(stage(funnel, 'reached').id);
  });

  it('asks the plan as it runs: Starter keeps the rule and runs nothing, Growth runs it', async () => {
    const ws = await workspace('time-plan', 'starter');
    const funnel = await defaultFunnel(ws);
    const id = await leadAt(ws, funnel, 'appointment', '+14165550308', { appointment_time: ago(5 * HOUR_MS) });
    await rules.runTimeRules();
    expect(await adminDb.leadTask.count({ where: { leadId: id } })).toBe(0);
    await setPlan(ws, 'growth');
    await rules.runTimeRules();
    expect(await adminDb.leadTask.count({ where: { leadId: id } })).toBe(1);
  });

  it('leaves alone a workspace with Leads off, a closed lead and a paused-out (parked) lead', async () => {
    const ws = await workspace('time-skips');
    const funnel = await defaultFunnel(ws);
    const parked = await leadAt(ws, funnel, 'appointment', '+14165550309', { appointment_time: ago(5 * HOUR_MS) });
    await adminDb.lead.update({ where: { id: parked }, data: { status: 'unreachable' } });

    const off = await workspace('time-off');
    const offFunnel = await defaultFunnel(off);
    const offLead = await leadAt(off, offFunnel, 'appointment', '+14165550310', { appointment_time: ago(5 * HOUR_MS) });
    await adminDb.tenantOverride.update({ where: { tenantId: off.workspaceId }, data: { flagsJson: { leads: false } } });
    await app.get(PlatformConfigService).invalidateWorkspace(off.workspaceId);

    await rules.runTimeRules();
    expect(await adminDb.leadTask.count({ where: { leadId: { in: [parked, offLead] } } })).toBe(0);
  });
});

describe('funnel hand-off rules (CRM §5.5)', () => {
  it('makes one linked lead in the target funnel once the days have passed, and none on a second run', async () => {
    const ws = await workspace('handoff-rule');
    const funnel = await defaultFunnel(ws);
    const target = await secondFunnel(ws);
    await handoffRules(funnel.id, [{ from_stage_id: terminal(funnel, 'lost').id, lost_reasons: ['not_now', 'no_budget'], after_days: 60, to_funnel_id: target.id }]);
    const due = await lostLead(ws, funnel, '+14165550311', 'not_now', 61);
    const early = await lostLead(ws, funnel, '+14165550312', 'not_now', 10);
    const otherReason = await lostLead(ws, funnel, '+14165550313', 'not_interested', 90);
    await adminDb.lead.update({ where: { id: due }, data: { consentSource: 'web_form', fieldsJson: { need: { value: 'A new kitchen', origin: 'call', confirmed: true, updated_at: new Date().toISOString() } } } });
    await rules.runHandoffs();
    await rules.runHandoffs();

    const made = await successors(due);
    expect(made).toHaveLength(1);
    const entry = target.stages.find((s) => s.type === 'open')!;
    expect(made[0]).toMatchObject({ funnelId: target.id, stageId: entry.id, status: 'open', consentSource: 'web_form' });
    expect(made[0]!.fieldsJson).toMatchObject({ need: { value: 'A new kitchen' } });
    expect(await row(due)).toMatchObject({ status: 'lost', lostReason: 'not_now' });
    expect(await adminDb.stageHistory.findMany({ where: { leadId: made[0]!.id } })).toMatchObject([{ decision: 'handoff', actorType: 'system', toStageId: entry.id }]);
    const both = await adminDb.leadActivity.findMany({ where: { leadId: { in: [due, made[0]!.id] }, type: 'handoff' } });
    expect(both).toHaveLength(2);
    expect(both.every((a) => a.actorType === 'system' && (a.payloadJson as { via?: string }).via === 'funnel_rule')).toBe(true);

    expect(await successors(early)).toHaveLength(0);
    expect(await successors(otherReason)).toHaveLength(0);
  });

  it('starts the new lead at the rule’s stage when it names an open one', async () => {
    const ws = await workspace('handoff-stage');
    const funnel = await defaultFunnel(ws);
    const target = await secondFunnel(ws);
    const second = target.stages.filter((s) => s.type === 'open')[1]!;
    await handoffRules(funnel.id, [{ from_stage_id: terminal(funnel, 'won').id, lost_reasons: [], after_days: 0, to_funnel_id: target.id, to_stage_id: second.id }]);
    const id = await lead(ws, '+14165550314');
    await adminDb.lead.update({ where: { id }, data: { stageId: terminal(funnel, 'won').id, status: 'won', enteredStageAt: new Date(Date.now() - HOUR_MS) } });
    await rules.runHandoffs();
    expect(await successors(id)).toMatchObject([{ stageId: second.id }]);
  });

  it('never hands off a do-not-call person, a person already live in the target, or into an archived funnel', async () => {
    const ws = await workspace('handoff-refused', 'scale');
    const funnel = await defaultFunnel(ws);
    const target = await secondFunnel(ws);
    const gone = await secondFunnel(ws);
    await handoffRules(funnel.id, [
      { from_stage_id: terminal(funnel, 'lost').id, lost_reasons: ['chose_competitor'], after_days: 0, to_funnel_id: gone.id },
      { from_stage_id: terminal(funnel, 'lost').id, lost_reasons: [], after_days: 0, to_funnel_id: target.id },
    ]);
    await adminDb.funnel.update({ where: { id: gone.id }, data: { status: 'archived' } });

    const dnc = await lostLead(ws, funnel, '+14165550315', 'not_now', 2);
    await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: '+14165550315', source: 'manual' } });

    const live = await lostLead(ws, funnel, '+14165550316', 'not_now', 2);
    const again = await call('POST', '/leads', await as(ws), { phone: '+14165550316', funnel_id: target.id });
    expect(again.status, JSON.stringify(again.body)).toBe(201);

    const archived = await lostLead(ws, funnel, '+14165550317', 'chose_competitor', 2);

    const tick = await rules.runHandoffs();
    expect(await successors(dnc)).toHaveLength(0);
    expect(await successors(live)).toHaveLength(0);
    expect(await successors(archived)).toHaveLength(0);
    expect(tick.refused).toMatchObject({ dnc: expect.any(Number), lead_exists: expect.any(Number), target_gone: expect.any(Number) });
  });

  it('leaves a lead that already came back into its own funnel alone', async () => {
    const ws = await workspace('handoff-reentry');
    const funnel = await defaultFunnel(ws);
    const target = await secondFunnel(ws);
    await handoffRules(funnel.id, [{ from_stage_id: terminal(funnel, 'lost').id, lost_reasons: [], after_days: 0, to_funnel_id: target.id }]);
    const old = await lostLead(ws, funnel, '+14165550318', 'no_budget', 5);
    const back = await call('POST', '/leads', await as(ws), { phone: '+14165550318' });
    expect(back.status, JSON.stringify(back.body)).toBe(201);
    await rules.runHandoffs();
    const after = await successors(old);
    expect(after).toHaveLength(1);
    expect(after[0]!.funnelId).toBe(funnel.id);
  });

  it('asks the plan as it runs, and stops at the plan’s stored leads', async () => {
    const ws = await workspace('handoff-plan', 'growth');
    const funnel = await defaultFunnel(ws);
    const target = await secondFunnel(ws);
    await handoffRules(funnel.id, [{ from_stage_id: terminal(funnel, 'lost').id, lost_reasons: [], after_days: 0, to_funnel_id: target.id }]);
    const id = await lostLead(ws, funnel, '+14165550319', 'not_now', 3);

    await setPlan(ws, 'starter');
    await rules.runHandoffs();
    expect(await successors(id)).toHaveLength(0);

    await setPlan(ws, 'growth');
    await adminDb.tenantOverride.update({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: true } } });
    const limits = await app.get(PlatformConfigService).leadLimitsFor(ws.workspaceId);
    const spy = app.get(PlatformConfigService);
    const original = spy.leadLimitsFor.bind(spy);
    spy.leadLimitsFor = async () => ({ ...limits, max_leads: 1 });
    try {
      await rules.runHandoffs();
      expect(await successors(id)).toHaveLength(0);
    } finally {
      spy.leadLimitsFor = original;
    }
    await rules.runHandoffs();
    expect(await successors(id)).toHaveLength(1);
  });
});

describe('a stuck playbook’s hand-off (CRM §5.7)', () => {
  it('makes the new lead once the days have passed, and stops calls to the old one', async () => {
    const ws = await workspace('handoff-stuck');
    const funnel = await defaultFunnel(ws);
    const target = await secondFunnel(ws);
    const qualified = stage(funnel, 'qualified');
    await adminDb.stage.update({ where: { id: qualified.id }, data: { stuckPlaybookJson: { action: 'handoff', handoff_funnel_id: target.id, after_days: 3 } } });
    const id = await leadAt(ws, funnel, 'qualified', '+14165550320');
    await adminDb.lead.update({ where: { id }, data: { enteredStageAt: new Date(Date.now() - 9 * DAY_MS) } });
    await app.get(StuckLeadsService).detect();
    expect(await row(id)).toMatchObject({ stuckActionTaken: 'handoff_scheduled', nextActionType: 'handoff' });

    // Not due yet: three days from the flag.
    await rules.runHandoffs();
    expect(await successors(id)).toHaveLength(0);

    await rules.runHandoffs(new Date(Date.now() + 4 * DAY_MS));
    await rules.runHandoffs(new Date(Date.now() + 5 * DAY_MS));
    const made = await successors(id);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ funnelId: target.id, status: 'open' });
    expect(await row(id)).toMatchObject({ status: 'open', stageId: qualified.id, stuckActionTaken: 'handed_off', nextActionType: 'none', nextActionAt: null, dialPaused: true });
    const activity = await adminDb.leadActivity.findFirst({ where: { leadId: id, type: 'handoff' } });
    expect(activity!.payloadJson).toMatchObject({ via: 'stuck_playbook', to_lead_id: made[0]!.id });
  });

  it('hands nothing off for a lead moved by hand since the flag', async () => {
    const ws = await workspace('handoff-stuck-moved');
    const funnel = await defaultFunnel(ws);
    const target = await secondFunnel(ws);
    await adminDb.stage.update({ where: { id: stage(funnel, 'qualified').id }, data: { stuckPlaybookJson: { action: 'handoff', handoff_funnel_id: target.id, after_days: 0 } } });
    const id = await leadAt(ws, funnel, 'qualified', '+14165550321');
    await adminDb.lead.update({ where: { id }, data: { enteredStageAt: new Date(Date.now() - 9 * DAY_MS) } });
    await app.get(StuckLeadsService).detect();
    const moved = await call('PATCH', `/leads/${id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'appointment').id });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await rules.runHandoffs(new Date(Date.now() + DAY_MS));
    expect(await successors(id)).toHaveLength(0);
  });
});

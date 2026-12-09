import { randomUUID } from 'node:crypto';
import { Prisma, adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FunnelResponse, LeadDetail, PlanTier } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CallRetentionService } from '../src/modules/calls/call-retention.service';
import { PlatformConfigService } from '../src/modules/config';
import { LeadPostcallService, LeadRulesService } from '../src/modules/leads';
import { type D5Harness, type TestWorkspace, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * The `lead-postcall` job and a stage's "hand off" call behaviour (CRM §5.4, §9, §14.4, §14.6,
 * §15; ADR 0053 §16): a call is read once, the judged decision moves the lead only with
 * `leads_auto_apply` on, a do-not-call request is never held, and a replay changes nothing.
 *
 * The scripted provider's default reading advances one stage on the caller's first line,
 * loses the lead on "not interested" and asks for do-not-call on "do not call".
 * Needs Postgres, Redis and the seed.
 */

let h: D5Harness;
let app: NestFastifyApplication;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let postcall: LeadPostcallService;
let rules: LeadRulesService;

const OUR_NUMBER = '+16475550100';
const TALK = 'Agent: Thank you for calling Maple Dental, how can I help?\nUser: Hi, I am looking for a quote for a new kitchen.\nAgent: Of course. Who am I speaking with?\nUser: Maria Lopez.';

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  postcall = app.get(LeadPostcallService);
  rules = app.get(LeadRulesService);
  // A flag resolves only for a key that has a row; the seed writes this one, an older database may not have it.
  await adminDb.featureFlag.upsert({ where: { key: 'leads_auto_apply' }, update: {}, create: { key: 'leads_auto_apply', defaultOn: false, rolloutPct: 0 } });
});

beforeEach(() => h.provider.reset());

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

async function workspace(label: string, opts: { autoApply?: boolean; planTier?: PlanTier } = {}): Promise<TestWorkspace> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: opts.planTier ?? 'growth', timezone: 'America/Toronto' } });
  await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true, leads_auto_apply: opts.autoApply === true } } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  return ws;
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

async function leadAt(ws: TestWorkspace, funnel: FunnelResponse, key: string, phone: string, fields: Record<string, unknown> = {}): Promise<string> {
  const id = await lead(ws, phone);
  await adminDb.lead.update({
    where: { id },
    data: { stageId: stage(funnel, key).id, fieldsJson: Object.fromEntries(Object.entries(fields).map(([k, value]) => [k, { value, origin: 'manual', confirmed: true }])) as Prisma.InputJsonValue },
  });
  return id;
}

/** An analysed inbound phone call as the lifecycle handlers leave it. */
async function inbound(ws: TestWorkspace, from: string | null, transcript: string | null = TALK, over: Partial<Prisma.CallUncheckedCreateInput> = {}): Promise<string> {
  const id = `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const endedAt = new Date();
  await adminDb.call.create({
    data: { id, tenantId: ws.workspaceId, channel: 'phone', direction: 'inbound', status: 'analyzed', fromNumber: from, toNumber: OUR_NUMBER, startedAt: new Date(endedAt.getTime() - 60_000), endedAt, durationS: 60, transcriptText: transcript, ...over },
  });
  return id;
}

const row = (id: string) => adminDb.lead.findUniqueOrThrow({ where: { id } });
const callRow = (id: string) => adminDb.call.findUniqueOrThrow({ where: { id } });
const history = (leadId: string) => adminDb.stageHistory.findMany({ where: { leadId }, orderBy: { createdAt: 'asc' } });
const activities = (leadId: string, type: string) => adminDb.leadActivity.findMany({ where: { leadId, type: type as never }, orderBy: { createdAt: 'asc' } });
const reviews = (leadId: string) => adminDb.reviewItem.findMany({ where: { leadId } });
const successors = (id: string) => adminDb.lead.findMany({ where: { previousLeadId: id } });

describe('whose call it is (CRM §9.1, §14.6)', () => {
  it('a caller nobody knows becomes a lead at the default funnel’s first stage, with no consent recorded', async () => {
    const ws = await workspace('pc-new-caller');
    const funnel = await defaultFunnel(ws);
    const id = await inbound(ws, '+14165550401');
    const outcome = await postcall.process(id);
    expect(outcome).toMatchObject({ outcome: 'processed', created: true });

    const leadId = (outcome as { leadId: string }).leadId;
    expect(await row(leadId)).toMatchObject({ funnelId: funnel.id, stageId: stage(funnel, 'new').id, source: 'Inbound call', consentSource: 'none', status: 'open', touches: 1 });
    expect(await callRow(id)).toMatchObject({ leadId });
    expect((await callRow(id)).leadProcessedAt).toBeTruthy();
    expect((await history(leadId))[0]).toMatchObject({ decision: 'entry', callId: id, actorType: 'system' });
    expect(await adminDb.consentRecord.count({ where: { leadId } })).toBe(0);
  });

  it('a caller with a live lead is matched to it, and no second lead is made', async () => {
    const ws = await workspace('pc-known-caller');
    const leadId = await lead(ws, '+14165550402');
    const outcome = await postcall.process(await inbound(ws, '+14165550402'));
    expect(outcome).toMatchObject({ outcome: 'processed', leadId, created: false });
    expect(await adminDb.lead.count({ where: { tenantId: ws.workspaceId } })).toBe(1);
  });

  it('makes no lead when no funnel takes inbound callers, for a withheld number, or for a caller who never spoke', async () => {
    const ws = await workspace('pc-no-lead');
    const funnel = await defaultFunnel(ws);
    expect(await postcall.process(await inbound(ws, null))).toEqual({ outcome: 'skipped', why: 'no_lead' });
    expect(await postcall.process(await inbound(ws, '+14165550403', 'Agent: Thank you for calling Maple Dental, how can I help?'))).toEqual({ outcome: 'skipped', why: 'no_lead' });
    await adminDb.funnel.update({ where: { id: funnel.id }, data: { createFromInbound: false } });
    expect(await postcall.process(await inbound(ws, '+14165550404'))).toEqual({ outcome: 'skipped', why: 'no_lead' });
    expect(await adminDb.lead.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
    expect(h.provider.calls.filter((c) => c.kind === 'read_call')).toHaveLength(0);
  });

  it('leaves alone a test call, a browser call, a declined call and a workspace with Leads off', async () => {
    const ws = await workspace('pc-skips');
    await lead(ws, '+14165550405');
    expect(await postcall.process(await inbound(ws, '+14165550405', TALK, { isTest: true }))).toEqual({ outcome: 'skipped', why: 'test' });
    expect(await postcall.process(await inbound(ws, '+14165550405', TALK, { channel: 'web' }))).toEqual({ outcome: 'skipped', why: 'not_phone' });
    expect(await postcall.process(await inbound(ws, '+14165550405', null, { status: 'declined' }))).toEqual({ outcome: 'skipped', why: 'declined' });
    expect(await postcall.process('call_that_does_not_exist')).toEqual({ outcome: 'skipped', why: 'no_call' });

    await adminDb.tenantOverride.update({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: false } } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    expect(await postcall.process(await inbound(ws, '+14165550405'))).toEqual({ outcome: 'skipped', why: 'leads_off' });
    expect(h.provider.calls.filter((c) => c.kind === 'read_call')).toHaveLength(0);
  });
});

describe('the decision (CRM §9.2; ADR 0053 §16)', () => {
  it('with auto-apply off, a move the code would make waits for a person', async () => {
    const ws = await workspace('pc-held');
    const funnel = await defaultFunnel(ws);
    const leadId = await lead(ws, '+14165550411');
    const id = await inbound(ws, '+14165550411');
    expect(await postcall.process(id)).toMatchObject({ outcome: 'processed', decision: 'advance', result: 'review', held: true });

    expect(await row(leadId)).toMatchObject({ stageId: stage(funnel, 'new').id, needsReview: true, touches: 1, touchesInStage: 1, lastOutcome: 'reached' });
    const items = await reviews(leadId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ callId: id, status: 'open' });
    expect(items[0]!.suggestionJson).toMatchObject({ decision: 'advance', to_stage_id: stage(funnel, 'contacted').id, held_by: 'auto_apply_off' });
    expect((await history(leadId)).filter((r) => r.decision !== 'entry')).toHaveLength(0);
    const [entry] = await activities(leadId, 'call');
    expect(entry!.payloadJson).toMatchObject({ outcome: 'reached', held_by: 'auto_apply_off', decision: { decision: 'advance', outcome: 'review' } });
  });

  it('with auto-apply on, the lead moves with the evidence on the history row', async () => {
    const ws = await workspace('pc-moved', { autoApply: true });
    const funnel = await defaultFunnel(ws);
    const leadId = await lead(ws, '+14165550412');
    const id = await inbound(ws, '+14165550412');
    expect(await postcall.process(id)).toMatchObject({ outcome: 'processed', decision: 'advance', result: 'moved', held: false });

    expect(await row(leadId)).toMatchObject({ stageId: stage(funnel, 'contacted').id, needsReview: false, touches: 1, touchesInStage: 0, manualHold: false });
    const moved = (await history(leadId)).filter((r) => r.decision === 'advance');
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ fromStageId: stage(funnel, 'new').id, toStageId: stage(funnel, 'contacted').id, callId: id, actorType: 'ai' });
    expect(moved[0]!.evidenceJson).toEqual(['Hi, I am looking for a quote for a new kitchen.']);
    expect(await reviews(leadId)).toHaveLength(0);
  });

  it('a replayed call changes nothing', async () => {
    const ws = await workspace('pc-replay', { autoApply: true });
    const leadId = await lead(ws, '+14165550413');
    const id = await inbound(ws, '+14165550413');
    await postcall.process(id);
    expect(await postcall.process(id)).toEqual({ outcome: 'skipped', why: 'processed' });
    expect(await row(leadId)).toMatchObject({ touches: 1 });
    expect(await activities(leadId, 'call')).toHaveLength(1);
    expect(h.provider.calls.filter((c) => c.kind === 'read_call')).toHaveLength(1);
  });

  it('a stage skipped on the way gets its own history row, and fields the caller stated go on the card', async () => {
    const ws = await workspace('pc-skip', { autoApply: true });
    const funnel = await defaultFunnel(ws);
    const leadId = await lead(ws, '+14165550414');
    const transcript = 'Agent: Is this Maria, who asked about a kitchen?\nUser: Yes this is Maria, I made the enquiry.\nAgent: What are you looking for?\nUser: I need a full kitchen renovation.';
    h.provider.push({
      kind: 'ok_reading',
      value: {
        attempt_outcome: 'reached',
        summary: 'Maria confirmed the enquiry and wants a kitchen renovation.',
        sentiment: 'positive',
        field_updates: [
          { key: 'right_person', value: 'true', confidence: 0.95, evidence: 'Yes this is Maria, I made the enquiry.' },
          { key: 'need', value: 'Full kitchen renovation', confidence: 0.95, evidence: 'I need a full kitchen renovation.' },
        ],
        objections: [],
        dnc_requested: false,
        stage_decision: { decision: 'advance', to_stage: 'reached', confidence: 0.95, evidence: ['I need a full kitchen renovation.'], reason: 'Reached and stated the need.', lost_reason: '', stuck_blocker: '' },
      },
    });
    expect(await postcall.process(await inbound(ws, '+14165550414', transcript))).toMatchObject({ outcome: 'processed', result: 'moved' });

    const after = await row(leadId);
    expect(after.stageId).toBe(stage(funnel, 'reached').id);
    expect(after.fieldsJson).toMatchObject({ need: { value: 'Full kitchen renovation', origin: 'call' } });
    const rows = (await history(leadId)).filter((r) => r.decision !== 'entry');
    expect(rows.map((r) => [r.decision, r.toStageId])).toEqual([
      ['skip', stage(funnel, 'contacted').id],
      ['advance', stage(funnel, 'reached').id],
    ]);
    // Reached makes a task for a person (its call behaviour), once.
    const tasks = await adminDb.leadTask.findMany({ where: { leadId } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ origin: 'stage_rule', title: 'Follow up with Maria Lopez' });
    expect(after.nextActionType).toBe('task');
  });

  it('a do-not-call request is applied even with auto-apply off', async () => {
    const ws = await workspace('pc-dnc');
    const funnel = await defaultFunnel(ws);
    const leadId = await lead(ws, '+14165550415');
    const id = await inbound(ws, '+14165550415', 'Agent: Hello, this is Maple Dental.\nUser: Please do not call me again.');
    expect(await postcall.process(id)).toMatchObject({ outcome: 'processed', decision: 'lost', result: 'moved', held: false });

    expect(await row(leadId)).toMatchObject({ status: 'lost', lostReason: 'dnc', stageId: terminal(funnel, 'lost').id });
    expect(await adminDb.dncEntry.count({ where: { tenantId: ws.workspaceId, e164: '+14165550415', source: 'lead' } })).toBe(1);
    expect(await adminDb.consentRecord.count({ where: { leadId, kind: 'withdrawn', callId: id } })).toBe(1);
    expect(await adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action: 'dnc.added', targetId: leadId } })).toBe(1);
  });

  it('a call nobody spoke on is on the timeline and is no touch', async () => {
    const ws = await workspace('pc-silent');
    const leadId = await lead(ws, '+14165550416');
    expect(await postcall.process(await inbound(ws, '+14165550416', null))).toEqual({ outcome: 'recorded', leadId, why: 'no_conversation' });
    expect(await row(leadId)).toMatchObject({ touches: 0, lastOutcome: 'no_conversation', needsReview: false });
    expect(await activities(leadId, 'call')).toHaveLength(1);
    expect(h.provider.calls.filter((c) => c.kind === 'read_call')).toHaveLength(0);
  });

  it('a call from a person whose lead is closed is recorded and never read', async () => {
    const ws = await workspace('pc-closed');
    const funnel = await defaultFunnel(ws);
    const leadId = await lead(ws, '+14165550417');
    const id = await inbound(ws, '+14165550417', TALK, { leadId });
    await adminDb.lead.update({ where: { id: leadId }, data: { stageId: terminal(funnel, 'lost').id, status: 'lost', lostReason: 'not_interested' } });
    expect(await postcall.process(id)).toEqual({ outcome: 'recorded', leadId, why: 'closed_lead' });
    expect(h.provider.calls.filter((c) => c.kind === 'read_call')).toHaveLength(0);
  });

  it('a person’s move made since wins: the call is recorded and moves nothing', async () => {
    const ws = await workspace('pc-raced', { autoApply: true });
    const funnel = await defaultFunnel(ws);
    const leadId = await lead(ws, '+14165550418');
    const id = await inbound(ws, '+14165550418');
    const provider = h.provider;
    const original = provider.readCall.bind(provider);
    provider.readCall = async (request) => {
      await adminDb.lead.update({ where: { id: leadId }, data: { stageId: stage(funnel, 'qualified').id } });
      return original(request);
    };
    try {
      expect(await postcall.process(id)).toMatchObject({ outcome: 'processed', result: 'nothing' });
    } finally {
      provider.readCall = original;
    }
    expect((await row(leadId)).stageId).toBe(stage(funnel, 'qualified').id);
    expect((await activities(leadId, 'call'))[0]!.payloadJson).toMatchObject({ lead_changed: true });
  });
});

describe('when the model cannot be asked (CRM §14.4)', () => {
  it('throws for the queue to retry, then says so on the card, and a later replay reads the call', async () => {
    const ws = await workspace('pc-failed');
    const leadId = await lead(ws, '+14165550421');
    const id = await inbound(ws, '+14165550421');

    h.provider.push({ kind: 'fail', error: 'unavailable' });
    await expect(postcall.process(id, { lastAttempt: false })).rejects.toThrow();
    expect(await activities(leadId, 'call')).toHaveLength(0);

    h.provider.push({ kind: 'fail', error: 'unavailable' });
    expect(await postcall.process(id, { lastAttempt: true })).toEqual({ outcome: 'failed', leadId });
    expect(await row(leadId)).toMatchObject({ needsReview: true, touches: 0 });
    expect((await activities(leadId, 'call'))[0]!.payloadJson).toMatchObject({ processing: 'failed' });
    expect((await callRow(id)).leadProcessedAt).toBeNull();

    expect(await postcall.process(id)).toMatchObject({ outcome: 'processed', leadId });
    expect((await callRow(id)).leadProcessedAt).toBeTruthy();
  });

  it('asks nothing while generation is paused', async () => {
    const ws = await workspace('pc-paused');
    const leadId = await lead(ws, '+14165550422');
    const config = app.get(PlatformConfigService);
    const original = config.killSwitch.bind(config);
    config.killSwitch = async (key) => (key === 'pause_generation' ? true : original(key));
    try {
      expect(await postcall.process(await inbound(ws, '+14165550422'))).toEqual({ outcome: 'failed', leadId });
    } finally {
      config.killSwitch = original;
    }
    expect(h.provider.calls.filter((c) => c.kind === 'read_call')).toHaveLength(0);
  });
});

describe('a person’s move and the review queue', () => {
  it('a manual move closes the suggestion that was waiting', async () => {
    const ws = await workspace('pc-manual');
    const funnel = await defaultFunnel(ws);
    const leadId = await lead(ws, '+14165550431');
    await postcall.process(await inbound(ws, '+14165550431'));
    expect(await row(leadId)).toMatchObject({ needsReview: true });

    const res = await call('PATCH', `/leads/${leadId}/stage`, await as(ws), { to_stage_id: stage(funnel, 'contacted').id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await row(leadId)).toMatchObject({ needsReview: false, manualHold: true });
    const [item] = await reviews(leadId);
    expect(item).toMatchObject({ status: 'overridden', resolvedBy: ws.userId, overrideToStageId: stage(funnel, 'contacted').id });
  });
});

describe('retention (§17)', () => {
  it('the purge clears the quotes a call left on the history, the timeline and the review item', async () => {
    const ws = await workspace('pc-retention', { autoApply: true });
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { retentionDays: 30 } });
    const moved = await lead(ws, '+14165550441');
    const movedCall = await inbound(ws, '+14165550441');
    await postcall.process(movedCall);
    const held = await leadAt(ws, await defaultFunnel(ws), 'new', '+14165550442');
    await adminDb.tenantOverride.update({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: true } } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    const heldCall = await inbound(ws, '+14165550442');
    await postcall.process(heldCall);

    const old = new Date(Date.now() - 40 * 86_400_000);
    await adminDb.call.updateMany({ where: { id: { in: [movedCall, heldCall] } }, data: { endedAt: old } });
    await app.get(CallRetentionService).purgeExpired();

    expect((await callRow(movedCall)).purgedAt).toBeTruthy();
    const advance = (await history(moved)).find((r) => r.decision === 'advance')!;
    expect(advance.evidenceJson).toBeNull();
    expect(advance.reason).toBeNull();
    for (const entry of await adminDb.leadActivity.findMany({ where: { callId: { in: [movedCall, heldCall] } } })) expect(entry.payloadJson).toBeNull();
    const [item] = await reviews(held);
    expect(item!.suggestionJson).toEqual({ purged: true });
    expect(item!.exitCriterionSnapshot).toBeNull();
  });
});

describe('a stage that hands its leads off (CRM §5.4)', () => {
  async function handingOff(ws: TestWorkspace, key = 'qualified') {
    const funnel = await defaultFunnel(ws);
    const target = await secondFunnel(ws);
    const res = await call('PATCH', `/funnels/${funnel.id}/stages/${stage(funnel, key).id}`, await as(ws), { call_behaviour: 'handoff', handoff_funnel_id: target.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { funnel: res.body as unknown as FunnelResponse, target };
  }

  it('needs another active funnel of the workspace as its target', async () => {
    const ws = await workspace('ho-target');
    const other = await workspace('ho-target-other');
    const funnel = await defaultFunnel(ws);
    const foreign = await defaultFunnel(other);
    const url = `/funnels/${funnel.id}/stages/${stage(funnel, 'qualified').id}`;
    for (const body of [{ call_behaviour: 'handoff' }, { call_behaviour: 'handoff', handoff_funnel_id: funnel.id }, { call_behaviour: 'handoff', handoff_funnel_id: foreign.id }]) {
      const res = await call('PATCH', url, await as(ws), body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    const target = await secondFunnel(ws);
    const ok = await call('PATCH', url, await as(ws), { call_behaviour: 'handoff', handoff_funnel_id: target.id });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(stage(ok.body as unknown as FunnelResponse, 'qualified')).toMatchObject({ call_behaviour: 'handoff', handoff_funnel_id: target.id });

    // Another behaviour drops the target.
    const back = await call('PATCH', url, await as(ws), { call_behaviour: 'task' });
    expect(stage(back.body as unknown as FunnelResponse, 'qualified')).toMatchObject({ call_behaviour: 'task', handoff_funnel_id: null });
  });

  it('is refused on a plan without hand-off rules', async () => {
    const ws = await workspace('ho-plan', { planTier: 'starter' });
    const funnel = await defaultFunnel(ws);
    const other = await adminDb.funnel.create({ data: { tenantId: ws.workspaceId, name: 'Second', funnelType: 'inbound' } });
    const res = await call('PATCH', `/funnels/${funnel.id}/stages/${stage(funnel, 'qualified').id}`, await as(ws), { call_behaviour: 'handoff', handoff_funnel_id: other.id });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body).toMatchObject({ code: 'PLAN_LIMIT' });
  });

  it('a lead moved into the stage by hand gets one linked lead in the target funnel and no more calls here', async () => {
    const ws = await workspace('ho-manual');
    const { funnel, target } = await handingOff(ws);
    const leadId = await lead(ws, '+14165550451');
    const res = await call('PATCH', `/leads/${leadId}/stage`, await as(ws), { to_stage_id: stage(funnel, 'qualified').id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const next = await successors(leadId);
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ funnelId: target.id, status: 'open' });
    expect(await row(leadId)).toMatchObject({ stageId: stage(funnel, 'qualified').id, status: 'open', dialPaused: true, nextActionType: 'none' });

    // The daily sweep finds a successor and makes no second one.
    await rules.runHandoffs();
    expect(await successors(leadId)).toHaveLength(1);
  });

  it('a lead a call moved into the stage is handed off after the move', async () => {
    const ws = await workspace('ho-postcall', { autoApply: true });
    const { target } = await handingOff(ws, 'contacted');
    const leadId = await lead(ws, '+14165550452');
    expect(await postcall.process(await inbound(ws, '+14165550452'))).toMatchObject({ outcome: 'processed', result: 'moved' });
    const next = await successors(leadId);
    expect(next).toHaveLength(1);
    expect(next[0]!.funnelId).toBe(target.id);
  });

  it('the daily sweep hands off a lead already at the stage, and asks the plan as it runs', async () => {
    const ws = await workspace('ho-sweep');
    const { funnel } = await handingOff(ws);
    const leadId = await leadAt(ws, funnel, 'qualified', '+14165550453');

    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    await rules.runHandoffs();
    expect(await successors(leadId)).toHaveLength(0);

    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'growth' } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    await rules.runHandoffs();
    await rules.runHandoffs();
    expect(await successors(leadId)).toHaveLength(1);
  });

  it('never hands off a do-not-call person', async () => {
    const ws = await workspace('ho-dnc');
    const { funnel } = await handingOff(ws);
    const leadId = await leadAt(ws, funnel, 'qualified', '+14165550454');
    await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: '+14165550454', source: 'manual' } });
    await rules.runHandoffs();
    expect(await successors(leadId)).toHaveLength(0);
  });
});

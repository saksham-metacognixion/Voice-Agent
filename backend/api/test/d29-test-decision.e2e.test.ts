import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FunnelResponse, TestDecisionResponse } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { RedisCache, redisKeys } from '../src/modules/redis';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * C6 "Test with a transcript" (CRM §5.6, §10, ADR 0053 §13): the model's reading goes
 * through the gate and the guard rails, nothing is written, and the route is refused where
 * a model call should not be made. The provider is the scripted one; the guard rails
 * themselves are `shared/schemas/src/lead-decision.test.ts`.
 *
 * Needs Postgres, Redis and the seed.
 */

let h: D5Harness;
let app: NestFastifyApplication;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;

const TRANSCRIPT = [
  'Agent: Hi, is this Maria? You asked about a kitchen renovation.',
  'User: Yes, this is Maria. We want a new kitchen.',
  'User: We have about 25 to 30 thousand set aside, ideally January.',
  'Agent: Thank you. Someone will call to arrange a visit.',
].join('\n');

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
});

beforeEach(() => {
  h.provider.calls.length = 0;
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

async function workspace(label: string, leads = true): Promise<TestWorkspace> {
  const ws = await createWorkspace(label);
  if (leads) {
    await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  }
  return ws;
}

const as = (ws: TestWorkspace, sub = ws.sub) => auth(sub, ws.workspaceId);

async function defaultFunnel(ws: TestWorkspace): Promise<FunnelResponse> {
  const res = await call('GET', '/funnels', await as(ws));
  expect(res.status).toBe(200);
  return (res.body.funnels as FunnelResponse[])[0]!;
}

const stage = (funnel: FunnelResponse, key: string) => funnel.stages.find((s) => s.key === key)!;

async function test(ws: TestWorkspace, funnel: FunnelResponse, key: string, transcript = TRANSCRIPT, sub = ws.sub) {
  return call('POST', `/funnels/${funnel.id}/test-decision`, await as(ws, sub), { transcript, stage_id: stage(funnel, key).id });
}

const readCalls = () => h.provider.calls.filter((c) => c.kind === 'read_call');

describe('a transcript read against a funnel', () => {
  it('answers the decision the guard rails made, with the caller’s words as evidence, and writes nothing', async () => {
    const ws = await workspace('td-advance');
    const funnel = await defaultFunnel(ws);
    const before = { leads: await adminDb.lead.count({ where: { tenantId: ws.workspaceId } }), reviews: await adminDb.reviewItem.count({ where: { tenantId: ws.workspaceId } }), ledger: await adminDb.creditLedger.count({ where: { tenantId: ws.workspaceId } }) };

    // New has no required fields, so the scripted "one stage on" is applied.
    const res = await test(ws, funnel, 'new');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as unknown as TestDecisionResponse;
    expect(body.decision).toMatchObject({ outcome: 'apply', decision: 'advance', to_stage_id: stage(funnel, 'contacted').id, skipped_stage_ids: [], evidence: ['Yes, this is Maria. We want a new kitchen.'] });
    expect(body.threshold).toBe(0.8);
    expect(body.attempt_outcome).toBe('reached');

    expect(readCalls()).toHaveLength(1);
    const sent = readCalls()[0]!.request;
    expect(sent.user).toContain('"key": "contacted"');
    expect(sent.user).toContain('The lead is at the stage with key "new".');
    expect(sent.user).toContain(TRANSCRIPT);

    expect(await adminDb.lead.count({ where: { tenantId: ws.workspaceId } })).toBe(before.leads);
    expect(await adminDb.reviewItem.count({ where: { tenantId: ws.workspaceId } })).toBe(before.reviews);
    expect(await adminDb.creditLedger.count({ where: { tenantId: ws.workspaceId } })).toBe(before.ledger);
  });

  it('holds back an advance the model asked for when a required field was not captured', async () => {
    const ws = await workspace('td-missing');
    const funnel = await defaultFunnel(ws);
    const res = await test(ws, funnel, 'contacted');
    const body = res.body as unknown as TestDecisionResponse;
    expect(body.decision).toMatchObject({ outcome: 'nothing', decision: 'stay', to_stage_id: null });
    expect(body.decision.adjustments).toEqual([{ kind: 'missing_required_fields', stage_id: stage(funnel, 'contacted').id, fields: ['right_person', 'need'] }]);
  });

  it('keeps the model’s field updates that are the funnel’s, typed, and applies the move they allow', async () => {
    const ws = await workspace('td-fields');
    const funnel = await defaultFunnel(ws);
    h.provider.push({
      kind: 'ok_reading',
      value: {
        attempt_outcome: 'reached',
        summary: 'Maria wants a new kitchen and has a budget.',
        sentiment: 'positive',
        field_updates: [
          { key: 'right_person', value: 'true', confidence: 0.95, evidence: 'Yes, this is Maria' },
          { key: 'need', value: 'A new kitchen', confidence: 0.9, evidence: 'We want a new kitchen' },
          { key: 'shoe_size', value: '42', confidence: 0.9, evidence: 'We want a new kitchen' },
        ],
        objections: [],
        dnc_requested: false,
        stage_decision: { decision: 'advance', to_stage: 'qualified', confidence: 0.91, evidence: ['We want a new kitchen', 'money is no object'], reason: 'Need stated.', lost_reason: '', stuck_blocker: '' },
      },
    });
    const body = (await test(ws, funnel, 'new')).body as unknown as TestDecisionResponse;
    expect(body.field_updates).toEqual([
      { key: 'right_person', value: true, confidence: 0.95, evidence: 'Yes, this is Maria', confirmed: true },
      { key: 'need', value: 'A new kitchen', confidence: 0.9, evidence: 'We want a new kitchen', confirmed: true },
    ]);
    // Asked for Qualified; Reached's budget and timeline were not captured, so the move stops there.
    expect(body.decision).toMatchObject({ outcome: 'apply', decision: 'advance', to_stage_id: stage(funnel, 'reached').id, skipped_stage_ids: [stage(funnel, 'contacted').id], evidence: ['We want a new kitchen'] });
    expect(body.decision.adjustments.map((a) => a.kind)).toEqual(['unknown_field', 'evidence_not_in_transcript', 'skip_stopped']);
  });

  it('a do-not-call request is a lost lead whatever else was said', async () => {
    const ws = await workspace('td-dnc');
    const funnel = await defaultFunnel(ws);
    const body = (await test(ws, funnel, 'reached', 'Agent: Hi, is this Maria?\nUser: Please do not call this number again.')).body as unknown as TestDecisionResponse;
    expect(body.decision).toMatchObject({ outcome: 'apply', decision: 'lost', lost_reason: 'dnc', to_stage_id: stage(funnel, 'lost').id });
  });

  it('survives an answer with broken parts, and answers 503 in our words for one that is not JSON', async () => {
    const ws = await workspace('td-broken');
    const funnel = await defaultFunnel(ws);
    h.provider.push({ kind: 'ok_reading', value: { summary: 7, field_updates: 'none', stage_decision: { decision: 'promote', confidence: 'high' } } });
    const repaired = await test(ws, funnel, 'new');
    expect(repaired.status).toBe(200);
    expect((repaired.body as unknown as TestDecisionResponse).decision).toMatchObject({ outcome: 'nothing', decision: 'stay' });

    h.provider.push({ kind: 'raw', text: 'I think the lead should advance.' });
    const broken = await test(ws, funnel, 'new');
    expect(broken.status).toBe(503);
    expect(broken.body.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(String(broken.body.message)).not.toMatch(/scripted|anthropic|claude|model|json/i);
  });
});

describe('where the route refuses', () => {
  it('is behind the leads flag', async () => {
    const ws = await workspace('td-flag-off', false);
    const res = await call('POST', '/funnels/0b0e7c1e-6f0a-4c50-9a35-0d6f6c5f3a10/test-decision', await as(ws), { transcript: TRANSCRIPT, stage_id: '0b0e7c1e-6f0a-4c50-9a35-0d6f6c5f3a10' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('LEADS_DISABLED');
    expect(readCalls()).toHaveLength(0);
  });

  it('is an editor’s but not a viewer’s, and needs a verified email', async () => {
    const ws = await workspace('td-roles');
    const funnel = await defaultFunnel(ws);
    const editor = await addMember(ws.workspaceId, 'td-editor', 'editor');
    const viewer = await addMember(ws.workspaceId, 'td-viewer', 'viewer');
    expect((await test(ws, funnel, 'new', TRANSCRIPT, editor.sub)).status).toBe(200);
    const refused = await test(ws, funnel, 'new', TRANSCRIPT, viewer.sub);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('FORBIDDEN_ROLE');

    const unverified = { authorization: `Bearer ${await h.customerTenant.mint(ws.sub, { emailVerified: false })}`, 'x-workspace-id': ws.workspaceId };
    const res = await call('POST', `/funnels/${funnel.id}/test-decision`, unverified, { transcript: TRANSCRIPT, stage_id: stage(funnel, 'new').id });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EMAIL_UNVERIFIED');
    expect(readCalls()).toHaveLength(1);
  });

  it('refuses a stage that is not an open stage of this funnel, a transcript too short or too long, and another workspace’s funnel', async () => {
    const ws = await workspace('td-invalid');
    const other = await workspace('td-invalid-other');
    const funnel = await defaultFunnel(ws);
    const foreign = await defaultFunnel(other);

    for (const key of ['won', 'lost']) {
      const res = await test(ws, funnel, key);
      expect(res.status).toBe(422);
      expect((res.body.fields as Array<{ field: string }>)[0]!.field).toBe('stage_id');
    }
    const wrongFunnel = await call('POST', `/funnels/${funnel.id}/test-decision`, await as(ws), { transcript: TRANSCRIPT, stage_id: stage(foreign, 'new').id });
    expect(wrongFunnel.status).toBe(422);
    expect((await test(ws, funnel, 'new', 'hi')).status).toBe(422);
    expect((await test(ws, funnel, 'new', 'x'.repeat(30_001))).status).toBe(422);

    const notMine = await call('POST', `/funnels/${foreign.id}/test-decision`, await as(ws), { transcript: TRANSCRIPT, stage_id: stage(foreign, 'new').id });
    expect(notMine.status).toBe(404);
    expect(readCalls()).toHaveLength(0);
  });

  it('is refused under pause_generation and for a paused workspace, before any model call', async () => {
    const ws = await workspace('td-paused');
    const funnel = await defaultFunnel(ws);
    const config = app.get(PlatformConfigService);
    await config.setKillSwitch('pause_generation', { on: true, reason: 'e2e' });
    try {
      const res = await test(ws, funnel, 'new');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('GENERATION_PAUSED');
    } finally {
      await config.setKillSwitch('pause_generation', { on: false });
    }
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { pausedAt: new Date() } });
    const paused = await test(ws, funnel, 'new');
    expect(paused.body.code).toBe('WORKSPACE_PAUSED');
    expect(readCalls()).toHaveLength(0);
  });

  it('allows twenty an hour, and a failed read does not use one up', async () => {
    const ws = await workspace('td-limit');
    const funnel = await defaultFunnel(ws);
    const cache = app.get(RedisCache);
    const window = redisKeys.testDecisionWindow(ws.workspaceId);

    h.provider.push({ kind: 'fail', error: 'unavailable' });
    expect((await test(ws, funnel, 'new')).status).toBe(503);
    expect(await cache.get(window)).toBeNull();

    expect((await test(ws, funnel, 'new')).status).toBe(200);
    expect(Number(await cache.get(window))).toBe(1);
    for (let i = 0; i < 19; i += 1) await cache.increment(window, 3_600);
    const calls = readCalls().length;
    const refused = await test(ws, funnel, 'new');
    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe('RATE_LIMITED');
    expect(readCalls()).toHaveLength(calls);
  });
});

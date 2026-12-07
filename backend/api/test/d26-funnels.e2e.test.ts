import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FunnelResponse } from '@portal/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * Funnels and stages (CRM §5, ADR 0053) through the API: the default funnel, the shape
 * rules on every write, who may change a funnel, and what a stage with leads refuses.
 *
 * Needs Postgres, Redis and the seed (the four funnel templates come from `pnpm db:seed`).
 */

let h: D5Harness;
let app: NestFastifyApplication;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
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

const keys = (funnel: FunnelResponse) => funnel.stages.map((s) => s.key);
const stage = (funnel: FunnelResponse, key: string) => funnel.stages.find((s) => s.key === key)!;

/** One open lead at a stage, as an import would leave it. */
async function leadAt(ws: TestWorkspace, funnel: FunnelResponse, key: string, phone: string) {
  const contact = await adminDb.contact.create({ data: { tenantId: ws.workspaceId, phoneE164: phone } });
  return adminDb.lead.create({ data: { tenantId: ws.workspaceId, contactId: contact.id, funnelId: funnel.id, stageId: stage(funnel, key).id } });
}

describe('the module is behind its flag', () => {
  it('answers LEADS_DISABLED on every route while the flag is off, and creates nothing', async () => {
    const ws = await workspace('funnels-off', false);
    for (const [method, path] of [['GET', '/funnels'], ['GET', '/funnels/templates'], ['POST', '/funnels']] as const) {
      const res = await call(method, path, await as(ws), method === 'POST' ? { template_id: 'quote' } : undefined);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('LEADS_DISABLED');
    }
    expect(await adminDb.funnel.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });
});

describe('templates and the default funnel', () => {
  it('lists the four P1 templates, each a valid funnel', async () => {
    const ws = await workspace('funnels-templates');
    const res = await call('GET', '/funnels/templates', await as(ws));
    expect(res.status).toBe(200);
    const ids = (res.body.templates as Array<{ id: string }>).map((t) => t.id);
    expect(ids).toEqual(expect.arrayContaining(['inbound_lead', 'outbound_list', 'quote', 'appointment']));
  });

  it('gives a workspace its default funnel on the first read, once', async () => {
    const ws = await workspace('funnels-default');
    const [a, b] = await Promise.all([call('GET', '/funnels', await as(ws)), call('GET', '/funnels', await as(ws))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await adminDb.funnel.count({ where: { tenantId: ws.workspaceId } })).toBe(1);

    const funnel = await defaultFunnel(ws);
    expect(funnel).toMatchObject({ template_id: 'inbound_lead', is_default: true, create_from_inbound: true, status: 'active', auto_apply_threshold: 0.8, playbook_version: 1 });
    expect(keys(funnel)).toEqual(['new', 'contacted', 'reached', 'qualified', 'appointment', 'won', 'lost']);
    expect(funnel.entry_stage_id).toBe(stage(funnel, 'new').id);
    expect(stage(funnel, 'reached').capture_fields.filter((f) => f.required_to_exit).map((f) => f.key)).toEqual(['budget', 'timeline', 'decision_maker']);
  });

  it('creates a second funnel from a template, which is not the default', async () => {
    const ws = await workspace('funnels-second');
    await defaultFunnel(ws);
    const res = await call('POST', '/funnels', await as(ws), { template_id: 'quote', name: 'Kitchen quotes' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Kitchen quotes', template_id: 'quote', is_default: false, create_from_inbound: false });
    const audit = await adminDb.auditLog.findFirst({ where: { tenantId: ws.workspaceId, action: 'funnel.created', targetId: res.body.id as string } });
    expect(audit?.actorUserId).toBe(ws.userId);

    const unknown = await call('POST', '/funnels', await as(ws), { template_id: 'no_such_template' });
    expect(unknown.status).toBe(404);
  });
});

describe('who may change a funnel', () => {
  it('lets any member read and only an owner or admin write', async () => {
    const ws = await workspace('funnels-roles');
    const funnel = await defaultFunnel(ws);
    const editor = await addMember(ws.workspaceId, 'funnels-editor', 'editor');
    const viewer = await addMember(ws.workspaceId, 'funnels-viewer', 'viewer');
    const admin = await addMember(ws.workspaceId, 'funnels-admin', 'admin');

    expect((await call('GET', `/funnels/${funnel.id}`, await as(ws, viewer.sub))).status).toBe(200);
    for (const member of [editor, viewer]) {
      const res = await call('PATCH', `/funnels/${funnel.id}`, await as(ws, member.sub), { name: 'Renamed' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN_ROLE');
    }
    const renamed = await call('PATCH', `/funnels/${funnel.id}`, await as(ws, admin.sub), { name: 'Renamed' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe('Renamed');
  });

  it('hides another workspace’s funnel behind a 404, for reads and writes', async () => {
    const mine = await workspace('funnels-mine');
    const theirs = await workspace('funnels-theirs');
    const funnel = await defaultFunnel(theirs);
    expect((await call('GET', `/funnels/${funnel.id}`, await as(mine))).status).toBe(404);
    expect((await call('PATCH', `/funnels/${funnel.id}`, await as(mine), { name: 'Taken' })).status).toBe(404);
    expect((await call('DELETE', `/funnels/${funnel.id}/stages/${stage(funnel, 'reached').id}`, await as(mine))).status).toBe(404);
    expect((await call('GET', '/funnels/not-a-uuid', await as(mine))).status).toBe(404);
  });
});

describe('funnel settings', () => {
  it('moves the default to another funnel, leaving exactly one', async () => {
    const ws = await workspace('funnels-switch');
    const first = await defaultFunnel(ws);
    const second = (await call('POST', '/funnels', await as(ws), { template_id: 'outbound_list' })).body as unknown as FunnelResponse;
    const res = await call('PATCH', `/funnels/${second.id}`, await as(ws), { is_default: true });
    expect(res.status).toBe(200);
    expect(res.body.is_default).toBe(true);
    const defaults = await adminDb.funnel.findMany({ where: { tenantId: ws.workspaceId, isDefault: true }, select: { id: true } });
    expect(defaults.map((f) => f.id)).toEqual([second.id]);
    expect((await call('PATCH', `/funnels/${first.id}`, await as(ws), { is_default: false })).status).toBe(422);
  });

  it('accepts an open stage of the funnel as the entry stage and refuses anything else', async () => {
    const ws = await workspace('funnels-entry');
    const funnel = await defaultFunnel(ws);
    const ok = await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { entry_stage_id: stage(funnel, 'qualified').id, auto_apply_threshold: 0.9, stuck_days: 10 });
    expect(ok.body).toMatchObject({ entry_stage_id: stage(funnel, 'qualified').id, auto_apply_threshold: 0.9, stuck_days: 10 });
    const terminal = await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { entry_stage_id: stage(funnel, 'won').id });
    expect(terminal.status).toBe(422);
    expect(terminal.body.fields).toEqual([expect.objectContaining({ field: 'entry_stage_id' })]);
    expect((await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { auto_apply_threshold: 1.2 })).status).toBe(422);
  });

  it('takes a hand-off from Lost to another funnel, and refuses one that starts mid-funnel or points at itself', async () => {
    const ws = await workspace('funnels-handoff');
    const funnel = await defaultFunnel(ws);
    const other = (await call('POST', '/funnels', await as(ws), { template_id: 'outbound_list' })).body as unknown as FunnelResponse;
    const rule = { from_stage_id: stage(funnel, 'lost').id, lost_reasons: ['not_now', 'no_budget'], after_days: 60, to_funnel_id: other.id };
    const ok = await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { handoff_rules: [rule] });
    expect(ok.status).toBe(200);
    expect(ok.body.handoff_rules).toEqual([expect.objectContaining({ after_days: 60, lost_reasons: ['not_now', 'no_budget'] })]);

    const midFunnel = await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { handoff_rules: [{ ...rule, from_stage_id: stage(funnel, 'reached').id }] });
    expect(midFunnel.status).toBe(422);
    const toItself = await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { handoff_rules: [{ ...rule, to_funnel_id: funnel.id }] });
    expect(toItself.status).toBe(422);
  });
});

describe('stages', () => {
  const newStage = { name: 'Site visit', agent_goal: 'Book a visit to see the work.', exit_criterion: 'A visit date was agreed.', capture_fields: [{ key: 'visit_date', type: 'date', required_to_exit: true }] };

  it('adds a stage after the one named, with its own key, and tells the agent to be republished', async () => {
    const ws = await workspace('stages-add');
    const funnel = await defaultFunnel(ws);
    const res = await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), { ...newStage, after_stage_id: stage(funnel, 'reached').id });
    expect(res.status).toBe(201);
    const after = res.body as unknown as FunnelResponse;
    expect(keys(after)).toEqual(['new', 'contacted', 'reached', 'site_visit', 'qualified', 'appointment', 'won', 'lost']);
    expect(after.stages.map((s) => s.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(after.playbook_version).toBe(2);

    const again = (await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), newStage)).body as unknown as FunnelResponse;
    expect(keys(again)).toEqual(['new', 'contacted', 'reached', 'site_visit', 'qualified', 'appointment', 'site_visit_2', 'won', 'lost']);
  });

  it('refuses an open stage without a goal or an exit criterion, and a thirteenth stage', async () => {
    const ws = await workspace('stages-shape');
    const funnel = await defaultFunnel(ws);
    const bare = await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), { name: 'No goal' });
    expect(bare.status).toBe(422);
    expect((bare.body.fields as Array<{ field: string }>).map((f) => f.field)).toEqual(['stages.no_goal', 'stages.no_goal']);

    for (let i = 0; i < 5; i += 1) expect((await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), { ...newStage, name: `Extra ${i}` })).status).toBe(201);
    const thirteenth = await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), { ...newStage, name: 'One too many' });
    expect(thirteenth.status).toBe(422);
    expect(await adminDb.stage.count({ where: { funnelId: funnel.id } })).toBe(12);
  });

  it('edits a stage, and counts a new goal as a playbook change but a new SLA not', async () => {
    const ws = await workspace('stages-edit');
    const funnel = await defaultFunnel(ws);
    const path = `/funnels/${funnel.id}/stages/${stage(funnel, 'reached').id}`;
    const sla = (await call('PATCH', path, await as(ws), { sla_days: 5, alert_on_entry: true })).body as unknown as FunnelResponse;
    expect(stage(sla, 'reached')).toMatchObject({ sla_days: 5, alert_on_entry: true });
    expect(sla.playbook_version).toBe(1);

    const goal = (await call('PATCH', path, await as(ws), { agent_goal: 'Find the budget and the timeline.', must_not: 'Promise a start date.' })).body as unknown as FunnelResponse;
    expect(stage(goal, 'reached')).toMatchObject({ agent_goal: 'Find the budget and the timeline.', must_not: 'Promise a start date.', sla_days: 5 });
    expect(goal.playbook_version).toBe(2);

    const emptied = await call('PATCH', path, await as(ws), { exit_criterion: null });
    expect(emptied.status).toBe(422);
    const renamedWon = (await call('PATCH', `/funnels/${funnel.id}/stages/${stage(funnel, 'won').id}`, await as(ws), { name: 'Booked' })).body as unknown as FunnelResponse;
    expect(stage(renamedWon, 'won').name).toBe('Booked');
  });

  it('reorders the open stages and keeps Won and Lost last', async () => {
    const ws = await workspace('stages-order');
    const funnel = await defaultFunnel(ws);
    const open = funnel.stages.filter((s) => s.type === 'open');
    const swapped = [open[0]!, open[2]!, open[1]!, open[3]!, open[4]!].map((s) => s.id);
    const res = await call('PUT', `/funnels/${funnel.id}/stages/order`, await as(ws), { stage_ids: swapped });
    expect(res.status).toBe(200);
    expect(keys(res.body as unknown as FunnelResponse)).toEqual(['new', 'reached', 'contacted', 'qualified', 'appointment', 'won', 'lost']);

    const withWon = await call('PUT', `/funnels/${funnel.id}/stages/order`, await as(ws), { stage_ids: [...swapped, stage(funnel, 'won').id] });
    expect(withWon.status).toBe(422);
    const missingOne = await call('PUT', `/funnels/${funnel.id}/stages/order`, await as(ws), { stage_ids: swapped.slice(1) });
    expect(missingOne.status).toBe(422);
  });

  it('deletes an empty open stage, keeps its row for history, and moves the entry stage on', async () => {
    const ws = await workspace('stages-delete');
    const funnel = await defaultFunnel(ws);
    const res = await call('DELETE', `/funnels/${funnel.id}/stages/${stage(funnel, 'new').id}`, await as(ws));
    expect(res.status).toBe(200);
    const after = res.body as unknown as FunnelResponse;
    expect(keys(after)).toEqual(['contacted', 'reached', 'qualified', 'appointment', 'won', 'lost']);
    expect(after.stages.map((s) => s.position)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(after.entry_stage_id).toBe(stage(after, 'contacted').id);
    const kept = await adminDb.stage.findUniqueOrThrow({ where: { id: stage(funnel, 'new').id } });
    expect(kept.deletedAt).not.toBeNull();
    expect(kept.position).toBe(7);

    // The deleted stage's key stays taken, so history never points at a reused one.
    const readded = (await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), { ...newStage, name: 'New' })).body as unknown as FunnelResponse;
    expect(keys(readded)).toContain('new_2');
  });

  it('refuses to delete a stage that holds leads, Won or Lost, or the last open stage', async () => {
    const ws = await workspace('stages-refuse');
    const funnel = await defaultFunnel(ws);
    await leadAt(ws, funnel, 'reached', '+14165550170');
    const held = await call('DELETE', `/funnels/${funnel.id}/stages/${stage(funnel, 'reached').id}`, await as(ws));
    expect(held.status).toBe(409);
    expect(held.body.code).toBe('STAGE_HAS_LEADS');
    expect((await call('GET', `/funnels/${funnel.id}`, await as(ws))).body.stages).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'reached', lead_count: 1 })]));

    const won = await call('DELETE', `/funnels/${funnel.id}/stages/${stage(funnel, 'won').id}`, await as(ws));
    expect(won.status).toBe(409);
    expect(won.body.code).toBe('CONFLICT');

    for (const key of ['new', 'contacted', 'qualified', 'appointment']) expect((await call('DELETE', `/funnels/${funnel.id}/stages/${stage(funnel, key).id}`, await as(ws))).status).toBe(200);
    await adminDb.lead.updateMany({ where: { funnelId: funnel.id }, data: { status: 'lost', lostReason: 'other' } });
    const last = await call('DELETE', `/funnels/${funnel.id}/stages/${stage(funnel, 'reached').id}`, await as(ws));
    expect(last.status).toBe(422);
  });
});

describe('archiving', () => {
  it('refuses the default funnel and a funnel with open or parked leads, then archives an empty one for good', async () => {
    const ws = await workspace('funnels-archive');
    const first = await defaultFunnel(ws);
    const isDefault = await call('POST', `/funnels/${first.id}/archive`, await as(ws));
    expect(isDefault.status).toBe(409);
    expect(isDefault.body.code).toBe('CONFLICT');

    const second = (await call('POST', '/funnels', await as(ws), { template_id: 'appointment' })).body as unknown as FunnelResponse;
    const lead = await leadAt(ws, second, 'requested', '+14165550171');
    await adminDb.lead.update({ where: { id: lead.id }, data: { status: 'unreachable' } });
    const parked = await call('POST', `/funnels/${second.id}/archive`, await as(ws));
    expect(parked.status).toBe(409);
    expect(parked.body.code).toBe('FUNNEL_HAS_LEADS');

    await adminDb.lead.update({ where: { id: lead.id }, data: { status: 'lost', lostReason: 'not_now' } });
    const archived = await call('POST', `/funnels/${second.id}/archive`, await as(ws));
    expect(archived.status).toBe(200);
    expect(archived.body.status).toBe('archived');
    const edit = await call('PATCH', `/funnels/${second.id}`, await as(ws), { name: 'Back again' });
    expect(edit.status).toBe(409);
    expect((await call('POST', `/funnels/${second.id}/stages`, await as(ws), { name: 'x', agent_goal: 'x', exit_criterion: 'x' })).status).toBe(409);
  });
});

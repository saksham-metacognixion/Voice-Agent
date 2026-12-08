import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DEFAULT_LEAD_LIMITS, type FunnelResponse, type PlanTier, funnelFieldCount } from '@portal/schemas';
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

/** On Pro unless a test is about a smaller plan's limits (CRM §5.10): a new workspace is on trial, one funnel. */
async function workspace(label: string, leads = true, planTier: PlanTier = 'pro'): Promise<TestWorkspace> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier } });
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

describe('what the funnels list says about each funnel (CRM §10 C6)', () => {
  const DAY = 86_400_000;

  it('answers no lists, no agent and no conversion for a funnel nothing has happened in', async () => {
    const ws = await workspace('funnels-facts-empty');
    const funnel = await defaultFunnel(ws);
    expect(funnel.list_count).toBe(0);
    expect(funnel.agent).toBeNull();
    expect(funnel.conversion).toBeNull();
    const one = await call('GET', `/funnels/${funnel.id}`, await as(ws));
    expect(one.body).toMatchObject({ list_count: 0, agent: null, conversion: null });
  });

  it('counts the funnel’s own lists and leaves archived ones out', async () => {
    const ws = await workspace('funnels-facts-lists');
    const funnel = await defaultFunnel(ws);
    const other = (await call('POST', '/funnels', await as(ws), { template_id: 'quote' })).body as FunnelResponse;
    const list = (funnelId: string, name: string, status = 'draft') => adminDb.leadList.create({ data: { tenantId: ws.workspaceId, funnelId, name, status } });
    await list(funnel.id, 'March import');
    await list(funnel.id, 'Trade show', 'running');
    await list(funnel.id, 'Last year', 'archived');
    await list(other.id, 'Quotes');
    const funnels = (await call('GET', '/funnels', await as(ws))).body.funnels as FunnelResponse[];
    expect(funnels.find((f) => f.id === funnel.id)!.list_count).toBe(2);
    expect(funnels.find((f) => f.id === other.id)!.list_count).toBe(1);
  });

  it('names the funnel’s agent with the version that rings leads, and nothing for a deleted agent', async () => {
    const ws = await workspace('funnels-facts-agent');
    const funnel = await defaultFunnel(ws);
    const agent = await adminDb.agent.create({ data: { tenantId: ws.workspaceId, name: 'Sophie' } });
    const version = (versionNo: number, playbookVersion: number | null) =>
      adminDb.agentVersion.create({ data: { agentId: agent.id, versionNo, source: 'generated', briefJson: {}, playbookVersion } });
    await version(1, 1);
    await version(2, null);
    await adminDb.funnel.update({ where: { id: funnel.id }, data: { agentId: agent.id } });

    // Never published: the newest draft, marked as one.
    expect((await defaultFunnel(ws)).agent).toEqual({ id: agent.id, name: 'Sophie', version_no: 2, published: false, playbook_version: null });

    await adminDb.agent.update({ where: { id: agent.id }, data: { publishedVersion: 1 } });
    const published = await defaultFunnel(ws);
    expect(published.agent).toEqual({ id: agent.id, name: 'Sophie', version_no: 1, published: true, playbook_version: 1 });
    expect(published.agent_id).toBe(agent.id);

    await adminDb.agent.update({ where: { id: agent.id }, data: { deletedAt: new Date() } });
    expect((await defaultFunnel(ws)).agent).toBeNull();
  });

  it('gives conversion as the leads of the last 30 days that ever reached Won, a reopened one included', async () => {
    const ws = await workspace('funnels-facts-conversion');
    const funnel = await defaultFunnel(ws);
    const wonStage = funnel.stages.find((s) => s.type === 'won')!;
    const lostStage = funnel.stages.find((s) => s.type === 'lost')!;

    await leadAt(ws, funnel, 'new', '+14165550201');
    const lost = await leadAt(ws, funnel, 'new', '+14165550202');
    await adminDb.lead.update({ where: { id: lost.id }, data: { status: 'lost', lostReason: 'not_now', stageId: lostStage.id } });
    const won = await leadAt(ws, funnel, 'new', '+14165550203');
    await adminDb.lead.update({ where: { id: won.id }, data: { status: 'won', stageId: wonStage.id } });
    // Won once, then moved back by a person: still a lead that reached Won.
    const reopened = await leadAt(ws, funnel, 'new', '+14165550204');
    await adminDb.stageHistory.create({ data: { tenantId: ws.workspaceId, leadId: reopened.id, funnelId: funnel.id, toStageId: wonStage.id, decision: 'manual', actorType: 'user' } });

    // None of these three is counted: too old, deleted, and another workspace's.
    const old = await leadAt(ws, funnel, 'new', '+14165550205');
    await adminDb.lead.update({ where: { id: old.id }, data: { status: 'won', stageId: wonStage.id, createdAt: new Date(Date.now() - 31 * DAY) } });
    const deleted = await leadAt(ws, funnel, 'new', '+14165550206');
    await adminDb.lead.update({ where: { id: deleted.id }, data: { status: 'won', stageId: wonStage.id, deletedAt: new Date() } });
    const elsewhere = await workspace('funnels-facts-conversion-other');
    const theirs = await defaultFunnel(elsewhere);
    await leadAt(elsewhere, theirs, 'new', '+14165550207');

    expect((await defaultFunnel(ws)).conversion).toEqual({ window_days: 30, entered: 4, won: 2, pct: 50 });
    expect((await defaultFunnel(elsewhere)).conversion).toEqual({ window_days: 30, entered: 1, won: 0, pct: 0 });
  });
});

describe('the builder’s stage actions (CRM §10 C6)', () => {
  it('previews the stage playbook from the open stages as they are now, for any member', async () => {
    const ws = await workspace('funnels-playbook');
    const funnel = await defaultFunnel(ws);
    const viewer = await addMember(ws.workspaceId, 'funnels-playbook-viewer', 'viewer');
    const first = funnel.stages[0]!;
    await call('PATCH', `/funnels/${funnel.id}/stages/${first.id}`, await as(ws), { must_not: 'Quote a price.' });

    const res = await call('GET', `/funnels/${funnel.id}/playbook`, await as(ws, viewer.sub));
    expect(res.status).toBe(200);
    expect(res.body.playbook_version).toBe(funnel.playbook_version + 1);
    const text = res.body.text as string;
    expect(text.startsWith('## Stage playbook')).toBe(true);
    for (const s of funnel.stages.filter((x) => x.type === 'open')) expect(text).toContain(`${s.name} (${s.key})`);
    expect(text).toContain(`Goal: ${first.agent_goal}`);
    expect(text).toContain(`What to find out: ${first.exit_criterion}`);
    expect(text).toContain('Never: Quote a price.');
    // Won and Lost are outcomes, not conversations.
    expect(text).not.toContain('(won)');
    expect(text).not.toContain('(lost)');

    const other = await workspace('funnels-playbook-other');
    expect((await call('GET', `/funnels/${funnel.id}/playbook`, await as(other))).status).toBe(404);
  });

  it('moves a stage’s open and parked leads to another open stage, each with a history row, then deletes it', async () => {
    const ws = await workspace('funnels-move-delete');
    const funnel = await defaultFunnel(ws);
    const [from, to] = [funnel.stages[1]!, funnel.stages[2]!];
    const a = await leadAt(ws, funnel, from.key, '+14165550301');
    const b = await leadAt(ws, funnel, from.key, '+14165550302');
    await adminDb.lead.update({ where: { id: b.id }, data: { status: 'unreachable', stuck: true, stuckSince: new Date(), touchesInStage: 3 } });
    const path = `/funnels/${funnel.id}/stages/${from.id}`;

    expect((await call('DELETE', path, await as(ws))).body.code).toBe('STAGE_HAS_LEADS');
    const won = funnel.stages.find((s) => s.type === 'won')!;
    for (const bad of [won.id, from.id, '00000000-0000-4000-8000-000000000000']) {
      const refused = await call('DELETE', `${path}?move_to=${bad}`, await as(ws));
      expect(refused.status).toBe(422);
      expect((refused.body.fields as Array<{ field: string }>)[0]!.field).toBe('move_to');
    }
    expect(await adminDb.lead.count({ where: { stageId: from.id } })).toBe(2);

    const res = await call('DELETE', `${path}?move_to=${to.id}`, await as(ws));
    expect(res.status).toBe(200);
    const left = res.body as unknown as FunnelResponse;
    expect(keys(left)).not.toContain(from.key);
    expect(stage(left, to.key).lead_count).toBe(2);

    const moved = await adminDb.lead.findMany({ where: { id: { in: [a.id, b.id] } }, orderBy: { createdAt: 'asc' } });
    expect(moved.map((l) => l.stageId)).toEqual([to.id, to.id]);
    // Parked stays parked; the stage's own counters start again.
    expect(moved.map((l) => l.status)).toEqual(['open', 'unreachable']);
    expect(moved[1]).toMatchObject({ stuck: false, stuckSince: null, touchesInStage: 0 });
    const history = await adminDb.stageHistory.findMany({ where: { leadId: { in: [a.id, b.id] }, toStageId: to.id } });
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ fromStageId: from.id, decision: 'manual', actorUserId: ws.userId });
    expect(history[0]!.reason).toContain(from.name);
    expect(await adminDb.leadActivity.count({ where: { leadId: { in: [a.id, b.id] }, type: 'stage' } })).toBe(2);
    const audit = await adminDb.auditLog.findFirst({ where: { tenantId: ws.workspaceId, action: 'funnel.stage_deleted' }, orderBy: { createdAt: 'desc' } });
    expect(audit!.metaJson).toMatchObject({ moved_leads: 2, moved_to_stage_id: to.id });
  });

  it('makes an open stage the Won stage while neither has lead history, and keeps one Won and one Lost last', async () => {
    const ws = await workspace('funnels-set-type');
    const funnel = await defaultFunnel(ws);
    const oldWon = funnel.stages.find((s) => s.type === 'won')!;
    const chosen = funnel.stages[1]!;
    const path = `/funnels/${funnel.id}/stages/${chosen.id}`;

    // The stage that stops being Won becomes an ordinary one and needs what every open stage needs.
    const bare = await call('PATCH', path, await as(ws), { type: 'won' });
    expect(bare.status).toBe(422);
    expect((bare.body.fields as Array<{ field: string }>)[0]!.field).toBe('type');
    await call('PATCH', `/funnels/${funnel.id}/stages/${oldWon.id}`, await as(ws), { agent_goal: 'Confirm the start date.', exit_criterion: 'A start date was agreed.' });

    const res = await call('PATCH', path, await as(ws), { type: 'won', name: 'Deposit paid' });
    expect(res.status).toBe(200);
    const after = res.body as unknown as FunnelResponse;
    expect(after.stages.map((s) => s.type).filter((t) => t !== 'open')).toEqual(['won', 'lost']);
    expect(after.stages.at(-2)).toMatchObject({ id: chosen.id, type: 'won', name: 'Deposit paid' });
    expect(after.stages[1]).toMatchObject({ id: oldWon.id, type: 'open' });
    expect(after.playbook_version).toBeGreaterThan(funnel.playbook_version);
    // Already that type: nothing to do, not an error.
    expect((await call('PATCH', path, await as(ws), { type: 'won' })).status).toBe(200);
    // A terminal stage cannot become the other terminal stage.
    expect((await call('PATCH', path, await as(ws), { type: 'lost' })).status).toBe(409);
  });

  it('refuses a type change once either stage has lead history, and changes nothing', async () => {
    const ws = await workspace('funnels-set-type-history');
    const funnel = await defaultFunnel(ws);
    const oldWon = funnel.stages.find((s) => s.type === 'won')!;
    await call('PATCH', `/funnels/${funnel.id}/stages/${oldWon.id}`, await as(ws), { agent_goal: 'Confirm the start date.', exit_criterion: 'A start date was agreed.' });
    const chosen = funnel.stages[1]!;
    // A lead that was won and later deleted is still history.
    const lead = await leadAt(ws, funnel, 'new', '+14165550311');
    await adminDb.lead.update({ where: { id: lead.id }, data: { status: 'won', stageId: oldWon.id, deletedAt: new Date() } });

    const res = await call('PATCH', `/funnels/${funnel.id}/stages/${chosen.id}`, await as(ws), { type: 'won' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('STAGE_HAS_HISTORY');
    expect(res.body.message).toBe('This stage has lead history and cannot be changed. You can rename it instead.');
    const now = await defaultFunnel(ws);
    expect(now.stages.map((s) => [s.id, s.type])).toEqual(funnel.stages.map((s) => [s.id, s.type]));

    // History on the chosen stage refuses it as well: its past leads would read as won.
    const lostStage = funnel.stages.find((s) => s.type === 'lost')!;
    await call('PATCH', `/funnels/${funnel.id}/stages/${lostStage.id}`, await as(ws), { agent_goal: 'Ask why.', exit_criterion: 'A reason was given.' });
    const passed = await leadAt(ws, funnel, 'new', '+14165550312');
    await adminDb.stageHistory.create({ data: { tenantId: ws.workspaceId, leadId: passed.id, funnelId: funnel.id, toStageId: chosen.id, decision: 'manual', actorType: 'user' } });
    expect((await call('PATCH', `/funnels/${funnel.id}/stages/${chosen.id}`, await as(ws), { type: 'lost' })).status).toBe(409);
  });
});

describe('plan limits (CRM §5.10)', () => {
  const onPlan = (ws: TestWorkspace, planTier: PlanTier) => adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier } });
  const newStage = (name: string, extra: Record<string, unknown> = {}) => ({ name, agent_goal: 'Learn the need.', exit_criterion: 'The need was stated.', ...extra });
  const field = (key: string) => ({ key, type: 'text' });

  it('answers the plan’s limits and what is used, and the default funnel fits the smallest plan', async () => {
    const ws = await workspace('limits-read', true, 'starter');
    const res = await call('GET', '/funnels', await as(ws));
    expect(res.status).toBe(200);
    expect(res.body.limits).toEqual(DEFAULT_LEAD_LIMITS.starter);
    expect(res.body.usage).toEqual({ funnels: 1, leads: 0 });
    const funnel = (res.body.funnels as FunnelResponse[])[0]!;
    expect(funnel.stages.length).toBeLessThanOrEqual(DEFAULT_LEAD_LIMITS.starter.max_stages_per_funnel);
    expect(funnelFieldCount(funnel.stages)).toBeLessThanOrEqual(DEFAULT_LEAD_LIMITS.starter.max_capture_fields_per_funnel);
  });

  it('refuses a second funnel on Starter and creates nothing, and allows it on Growth', async () => {
    const ws = await workspace('limits-funnels', true, 'starter');
    await defaultFunnel(ws);
    const refused = await call('POST', '/funnels', await as(ws), { template_id: 'quote' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'PLAN_LIMIT', fields: [{ field: 'template_id' }] });
    expect(await adminDb.funnel.count({ where: { tenantId: ws.workspaceId } })).toBe(1);

    await onPlan(ws, 'growth');
    expect((await call('POST', '/funnels', await as(ws), { template_id: 'quote' })).status).toBe(201);
    const third = await call('POST', '/funnels', await as(ws), { template_id: 'appointment' });
    expect(third.body.code).toBe('PLAN_LIMIT');
  });

  it('takes one of two funnels created at the same moment when the plan has room for one more', async () => {
    const ws = await workspace('limits-race', true, 'growth');
    await defaultFunnel(ws);
    const both = await Promise.all([call('POST', '/funnels', await as(ws), { template_id: 'quote' }), call('POST', '/funnels', await as(ws), { template_id: 'appointment' })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(await adminDb.funnel.count({ where: { tenantId: ws.workspaceId, status: 'active' } })).toBe(2);
  });

  it('stops a funnel at the plan’s stage and field counts, and counts a shared field once', async () => {
    const ws = await workspace('limits-stages', true, 'starter');
    const funnel = await defaultFunnel(ws);
    expect(funnel.stages).toHaveLength(7);
    const eighth = await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), newStage('Nurture', { capture_fields: [field('location')] }));
    expect(eighth.status).toBe(201);
    const ninth = await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), newStage('One more'));
    expect(ninth.status).toBe(400);
    expect(ninth.body).toMatchObject({ code: 'PLAN_LIMIT', fields: [{ field: 'stages' }] });

    const nurture = stage(eighth.body as unknown as FunnelResponse, 'nurture');
    const eleventh = await call('PATCH', `/funnels/${funnel.id}/stages/${nurture.id}`, await as(ws), { capture_fields: [field('location'), field('referred_by')] });
    expect(eleventh.status).toBe(400);
    expect(eleventh.body).toMatchObject({ code: 'PLAN_LIMIT', fields: [{ field: 'capture_fields' }] });
    expect((await call('GET', `/funnels/${funnel.id}`, await as(ws))).body.stages).toHaveLength(8);
  });

  it('keeps the template’s time rule on Starter, refuses a new or changed one, and refuses an automatic hand-off', async () => {
    const ws = await workspace('limits-gates', true, 'starter');
    const funnel = await defaultFunnel(ws);
    const appointment = stage(funnel, 'appointment');
    expect(appointment.time_rule).not.toBeNull();

    const renamed = await call('PATCH', `/funnels/${funnel.id}/stages/${appointment.id}`, await as(ws), { name: 'Booked', time_rule: appointment.time_rule });
    expect(renamed.status).toBe(200);
    expect(stage(renamed.body as unknown as FunnelResponse, 'appointment').time_rule).toEqual(appointment.time_rule);

    const changed = await call('PATCH', `/funnels/${funnel.id}/stages/${appointment.id}`, await as(ws), { time_rule: { ...appointment.time_rule, after_hours: 6 } });
    expect(changed.status).toBe(400);
    expect(changed.body).toMatchObject({ code: 'PLAN_LIMIT', fields: [{ field: 'stages.appointment' }] });
    const added = await call('PATCH', `/funnels/${funnel.id}/stages/${stage(funnel, 'reached').id}`, await as(ws), { time_rule: { field: 'timeline', after_hours: 48, action: 'task', task_template: 'Check in' } });
    expect(added.body.code).toBe('PLAN_LIMIT');

    for (const body of [{ call_behaviour: 'handoff' }, { stuck_playbook: { action: 'handoff', after_days: 30 } }]) {
      const res = await call('PATCH', `/funnels/${funnel.id}/stages/${stage(funnel, 'qualified').id}`, await as(ws), body);
      expect(res.body.code, JSON.stringify(body)).toBe('PLAN_LIMIT');
    }
    const cleared = await call('PATCH', `/funnels/${funnel.id}/stages/${appointment.id}`, await as(ws), { time_rule: null });
    expect(cleared.status).toBe(200);
  });

  it('binds a downgrade at the next request: what exists stays editable, nothing grows', async () => {
    const ws = await workspace('limits-downgrade', true, 'pro');
    const funnel = await defaultFunnel(ws);
    const other = (await call('POST', '/funnels', await as(ws), { template_id: 'outbound_list' })).body as unknown as FunnelResponse;
    const rule = { from_stage_id: stage(funnel, 'lost').id, lost_reasons: ['not_now'], after_days: 60, to_funnel_id: other.id };
    expect((await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { handoff_rules: [rule] })).status).toBe(200);
    for (const name of ['Nurture', 'Second look']) expect((await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), newStage(name))).status).toBe(201);

    await onPlan(ws, 'starter');
    const list = await call('GET', '/funnels', await as(ws));
    expect(list.body.limits).toEqual(DEFAULT_LEAD_LIMITS.starter);
    expect(list.body.usage).toMatchObject({ funnels: 2 });

    // Nine stages, two funnels and a hand-off rule: all over Starter, all still there to edit.
    expect((await call('PATCH', `/funnels/${other.id}`, await as(ws), { name: 'Old enquiries' })).status).toBe(200);
    expect((await call('PATCH', `/funnels/${funnel.id}/stages/${stage(funnel, 'new').id}`, await as(ws), { name: 'Just in' })).status).toBe(200);
    expect((await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { handoff_rules: [rule], stuck_days: 5 })).status).toBe(200);

    expect((await call('POST', `/funnels/${funnel.id}/stages`, await as(ws), newStage('Tenth'))).body.code).toBe('PLAN_LIMIT');
    expect((await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { handoff_rules: [{ ...rule, after_days: 30 }] })).body.code).toBe('PLAN_LIMIT');
    expect((await call('POST', '/funnels', await as(ws), { template_id: 'quote' })).body.code).toBe('PLAN_LIMIT');
    expect((await call('PATCH', `/funnels/${funnel.id}`, await as(ws), { handoff_rules: [] })).status).toBe(200);
  });
});

import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FunnelResponse, LeadDetail, LeadSummary, LeadsBoardResponse, PlanTier } from '@portal/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * Leads through the API (CRM §13 Leads, C1/C2, ADR 0053): create, edit, move by hand, merge,
 * hand off, do-not-call, bulk, export and delete; every change on the timeline; one open lead
 * per person per funnel through create, hand-off, reopen and merge; who may do what.
 *
 * Needs Postgres, Redis and the seed (the funnel templates come from `pnpm db:seed`).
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

/** A second funnel. The default one is read first, or the new funnel would become the default. */
async function secondFunnel(ws: TestWorkspace, template = 'quote'): Promise<FunnelResponse> {
  await defaultFunnel(ws);
  const res = await call('POST', '/funnels', await as(ws), { template_id: template });
  expect(res.status).toBe(201);
  return res.body as unknown as FunnelResponse;
}

const stage = (funnel: FunnelResponse, key: string) => funnel.stages.find((s) => s.key === key)!;

async function create(ws: TestWorkspace, body: Record<string, unknown>, sub = ws.sub) {
  return call('POST', '/leads', await as(ws, sub), body);
}

async function lead(ws: TestWorkspace, phone: string, extra: Record<string, unknown> = {}): Promise<LeadDetail> {
  const res = await create(ws, { phone, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as unknown as LeadDetail;
}

const timelineTypes = (detail: LeadDetail) => detail.timeline.map((t) => t.type);

describe('the routes are behind the leads flag', () => {
  it('answers LEADS_DISABLED and creates nothing', async () => {
    const ws = await workspace('leads-off', false);
    for (const [method, path, body] of [
      ['GET', '/leads', undefined],
      ['GET', '/leads/board', undefined],
      ['POST', '/leads', { phone: '+14165550101' }],
    ] as const) {
      const res = await call(method, path, await as(ws), body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('LEADS_DISABLED');
    }
    expect(await adminDb.lead.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });
});

describe('creating a lead', () => {
  it('enters the default funnel at its entry stage, reads the phone in the workspace country, and starts the timeline', async () => {
    const ws = await workspace('leads-create');
    const funnel = await defaultFunnel(ws);
    const created = await lead(ws, '(416) 555-0101', { full_name: 'Maria de la Cruz', email: 'maria@example.com', notes: 'Kitchen renovation', tags: ['webinar', 'webinar'] });
    expect(created.contact).toMatchObject({ phone: '+14165550101', first_name: 'Maria', last_name: 'de la Cruz', email: 'maria@example.com', phone_masked: false });
    expect(created.funnel_id).toBe(funnel.id);
    expect(created.stage_id).toBe(funnel.entry_stage_id);
    expect(created.consent_source).toBe('none');
    expect(created.tags).toEqual(['webinar']);
    expect(created.fields.notes).toMatchObject({ value: 'Kitchen renovation', origin: 'manual', confirmed: true });
    expect(timelineTypes(created)).toEqual(['stage']);
    expect(await adminDb.stageHistory.count({ where: { leadId: created.id, decision: 'entry' } })).toBe(1);
  });

  it('keeps a consent record for a lead with a consent source', async () => {
    const ws = await workspace('leads-consent');
    const created = await lead(ws, '+14165550102', { consent_source: 'web_form', consent_at: '2026-12-01T15:00:00.000Z', consent_evidence: 'Webinar sign-up form' });
    const records = await adminDb.consentRecord.findMany({ where: { leadId: created.id } });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ source: 'web_form', evidenceText: 'Webinar sign-up form', attestedByUserId: ws.userId });
  });

  it('refuses a number that is not one, a won stage, and a second open lead for the same person in the funnel', async () => {
    const ws = await workspace('leads-create-refusals');
    const funnel = await defaultFunnel(ws);
    let res = await create(ws, { phone: '4512' });
    expect(res.status).toBe(422);
    expect((res.body.fields as Array<{ field: string }>)[0]!.field).toBe('phone');

    res = await create(ws, { phone: '+14165550103', stage_id: stage(funnel, 'won').id });
    expect(res.status).toBe(422);

    await lead(ws, '+14165550103');
    res = await create(ws, { phone: '416 555 0103' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LEAD_EXISTS');
    expect(await adminDb.contact.count({ where: { tenantId: ws.workspaceId, phoneE164: '+14165550103' } })).toBe(1);
  });

  it('lets a person with a closed lead come back as a new lead linked to the old one', async () => {
    const ws = await workspace('leads-reentry');
    const funnel = await defaultFunnel(ws);
    const first = await lead(ws, '+14165550104');
    const lost = await call('PATCH', `/leads/${first.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'lost').id, lost_reason: 'no_budget' });
    expect(lost.status).toBe(200);
    const again = await lead(ws, '+14165550104');
    expect(again.previous_lead_id).toBe(first.id);
    expect(again.links).toEqual([expect.objectContaining({ id: first.id, relation: 'previous', status: 'lost', lost_reason: 'no_budget' })]);
  });
});

describe('editing and moving a lead', () => {
  it('edits the person, the owner, tags and card fields, each on the timeline', async () => {
    const ws = await workspace('leads-edit');
    const editor = await addMember(ws.workspaceId, 'leads-edit-editor', 'editor');
    const created = await lead(ws, '+14165550105', { fields: { budget: '25k' } });
    const res = await call('PATCH', `/leads/${created.id}`, await as(ws, editor.sub), {
      company: 'Lopez Renovations',
      owner_user_id: editor.userId,
      tags: ['hot'],
      interest_level: 4,
      dial_paused: true,
      fields: { budget: null, timeline: 'January' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const detail = res.body as unknown as LeadDetail;
    expect(detail).toMatchObject({ owner_user_id: editor.userId, tags: ['hot'], interest_level: 4, dial_paused: true });
    expect(detail.contact.company).toBe('Lopez Renovations');
    expect(Object.keys(detail.fields)).toEqual(['timeline']);
    expect(detail.timeline[0]).toMatchObject({ type: 'field_update', actor_user_id: editor.userId });
  });

  it('refuses an owner who is not a member and a time zone that is not one', async () => {
    const ws = await workspace('leads-edit-refusals');
    const other = await workspace('leads-edit-stranger');
    const created = await lead(ws, '+14165550106');
    expect((await call('PATCH', `/leads/${created.id}`, await as(ws), { owner_user_id: other.userId })).status).toBe(422);
    expect((await call('PATCH', `/leads/${created.id}`, await as(ws), { timezone: 'Mars/Olympus' })).status).toBe(422);
  });

  it('moves forward freely, back only with a reason, to Lost only with a reason, and holds the AI', async () => {
    const ws = await workspace('leads-move');
    const funnel = await defaultFunnel(ws);
    const created = await lead(ws, '+14165550107');
    const forward = await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'qualified').id, note: 'Budget stated' });
    expect(forward.status).toBe(200);
    expect(forward.body).toMatchObject({ stage_id: stage(funnel, 'qualified').id, manual_hold: true, status: 'open' });

    let res = await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'contacted').id });
    expect(res.status).toBe(422);
    expect((res.body.fields as Array<{ field: string }>)[0]!.field).toBe('reason');
    res = await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'contacted').id, reason: 'Wants to wait' });
    expect(res.status).toBe(200);

    res = await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'lost').id });
    expect(res.status).toBe(422);
    res = await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'lost').id, lost_reason: 'not_now' });
    expect(res.body).toMatchObject({ status: 'lost', lost_reason: 'not_now' });

    const history = await adminDb.stageHistory.findMany({ where: { leadId: created.id }, orderBy: { createdAt: 'asc' } });
    expect(history.map((h) => h.decision)).toEqual(['entry', 'manual', 'manual', 'manual']);
    expect(history[2]).toMatchObject({ reason: 'Wants to wait', actorType: 'user', actorUserId: ws.userId });
    const detail = res.body as unknown as LeadDetail;
    expect(timelineTypes(detail)).toEqual(['stage', 'stage', 'stage', 'stage']);
  });

  it('answers a move to the stage the lead is at with no new history', async () => {
    const ws = await workspace('leads-move-same');
    const created = await lead(ws, '+14165550108');
    const res = await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: created.stage_id });
    expect(res.status).toBe(200);
    expect(await adminDb.stageHistory.count({ where: { leadId: created.id } })).toBe(1);
  });

  it('refuses a stage of another funnel and a reopen that would give the person two open leads', async () => {
    const ws = await workspace('leads-move-refusals');
    const funnel = await defaultFunnel(ws);
    const quote = await secondFunnel(ws);
    const created = await lead(ws, '+14165550109');
    let res = await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: quote.stages[0]!.id });
    expect(res.status).toBe(422);

    await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'lost').id, lost_reason: 'not_now' });
    await lead(ws, '+14165550109');
    res = await call('PATCH', `/leads/${created.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'contacted').id, reason: 'Called back' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LEAD_EXISTS');
  });

  it('adds a note to the timeline', async () => {
    const ws = await workspace('leads-note');
    const created = await lead(ws, '+14165550110');
    const res = await call('POST', `/leads/${created.id}/notes`, await as(ws), { text: 'Prefers mornings' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ type: 'note', payload: { text: 'Prefers mornings' }, actor_user_id: ws.userId });
    const detail = (await call('GET', `/leads/${created.id}`, await as(ws))).body as unknown as LeadDetail;
    expect(detail.timeline[0]!.type).toBe('note');
  });
});

describe('hand-off, do-not-call and merge', () => {
  it('hands a lead off to another funnel with its consent, linked both ways, once', async () => {
    const ws = await workspace('leads-handoff');
    const quote = await secondFunnel(ws);
    const created = await lead(ws, '+14165550111', { consent_source: 'written', tags: ['vip'] });
    const res = await call('POST', `/leads/${created.id}/handoff`, await as(ws), { funnel_id: quote.id });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const next = res.body as unknown as LeadDetail;
    expect(next).toMatchObject({ funnel_id: quote.id, stage_id: quote.entry_stage_id, consent_source: 'written', tags: ['vip'], previous_lead_id: created.id });
    const source = (await call('GET', `/leads/${created.id}`, await as(ws))).body as unknown as LeadDetail;
    expect(source.links).toEqual([expect.objectContaining({ id: next.id, relation: 'next' })]);
    expect(source.timeline[0]!.type).toBe('handoff');

    const again = await call('POST', `/leads/${created.id}/handoff`, await as(ws), { funnel_id: quote.id });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('LEAD_EXISTS');
  });

  it('puts the phone on the do-not-call list once, and a do-not-call person is never handed off', async () => {
    const ws = await workspace('leads-dnc');
    const quote = await secondFunnel(ws);
    const created = await lead(ws, '+14165550112');
    const res = await call('POST', `/leads/${created.id}/dnc`, await as(ws), { reason: 'Asked not to be called' });
    expect(res.status).toBe(200);
    expect(res.body.dnc).toBe(true);
    expect(await adminDb.dncEntry.findMany({ where: { tenantId: ws.workspaceId } })).toEqual([expect.objectContaining({ e164: '+14165550112', source: 'lead' })]);
    await call('POST', `/leads/${created.id}/dnc`, await as(ws), {});
    expect(await adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action: 'dnc.added' } })).toBe(1);

    const handoff = await call('POST', `/leads/${created.id}/handoff`, await as(ws), { funnel_id: quote.id });
    expect(handoff.status).toBe(409);
    expect(handoff.body.code).toBe('DNC_LISTED');
    const dncList = await call('GET', '/dnc', await as(ws));
    expect((dncList.body.items as Array<{ source: string }>)[0]!.source).toBe('lead');
  });

  it('merges a duplicate into the open lead: fields filled, timeline joined, duplicate gone from the list', async () => {
    const ws = await workspace('leads-merge');
    const into = await lead(ws, '+14165550113', { fields: { budget: '25k' }, tags: ['a'] });
    const dup = await lead(ws, '+14165550114', { fields: { budget: '10k', timeline: 'Jan' }, tags: ['b'], consent_source: 'web_form' });
    await call('POST', `/leads/${dup.id}/notes`, await as(ws), { text: 'From the duplicate' });

    const res = await call('POST', `/leads/${into.id}/merge`, await as(ws), { from_lead_id: dup.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const merged = res.body as unknown as LeadDetail;
    expect(merged.fields.budget!.value).toBe('25k');
    expect(merged.fields.timeline!.value).toBe('Jan');
    expect(merged.tags).toEqual(['a', 'b']);
    // Another phone's consent is not this phone's.
    expect(merged.consent_source).toBe('none');
    expect(merged.timeline.map((t) => t.payload?.text).filter(Boolean)).toContain('From the duplicate');

    expect((await call('GET', `/leads/${dup.id}`, await as(ws))).status).toBe(404);
    const list = await call('GET', '/leads', await as(ws));
    expect((list.body.items as LeadSummary[]).map((l) => l.id)).toEqual([into.id]);
    expect(await adminDb.lead.findUnique({ where: { id: dup.id } })).toMatchObject({ mergedIntoId: into.id });
  });

  it('refuses a merge across funnels and into a closed lead', async () => {
    const ws = await workspace('leads-merge-refusals');
    const funnel = await defaultFunnel(ws);
    const quote = await secondFunnel(ws);
    const a = await lead(ws, '+14165550115');
    const b = await lead(ws, '+14165550116', { funnel_id: quote.id });
    expect((await call('POST', `/leads/${a.id}/merge`, await as(ws), { from_lead_id: b.id })).status).toBe(422);
    const c = await lead(ws, '+14165550117');
    await call('PATCH', `/leads/${a.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'won').id });
    expect((await call('POST', `/leads/${a.id}/merge`, await as(ws), { from_lead_id: c.id })).status).toBe(409);
  });
});

describe('reading: the table, the board, the viewer', () => {
  it('filters, searches, sorts and counts', async () => {
    const ws = await workspace('leads-list');
    const funnel = await defaultFunnel(ws);
    const a = await lead(ws, '+14165550118', { first_name: 'Aisha', company: 'Northwind', consent_source: 'web_form', tags: ['hot'] });
    const b = await lead(ws, '+14165550119', { first_name: 'Tom' });
    await call('PATCH', `/leads/${b.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'qualified').id });

    const list = async (q: string) => (await call('GET', `/leads?${q}`, await as(ws))).body as { items: LeadSummary[]; total: number };
    expect((await list('')).total).toBe(2);
    expect((await list('consent=yes')).items.map((l) => l.id)).toEqual([a.id]);
    expect((await list(`stage_id=${stage(funnel, 'qualified').id}`)).items.map((l) => l.id)).toEqual([b.id]);
    expect((await list('q=northwind')).items.map((l) => l.id)).toEqual([a.id]);
    expect((await list('q=5550119')).items.map((l) => l.id)).toEqual([b.id]);
    expect((await list('tag=hot')).items.map((l) => l.id)).toEqual([a.id]);
    expect((await list('owner=none')).total).toBe(2);

    const first = await list('limit=1&sort=created_at&order=asc');
    expect(first.items.map((l) => l.id)).toEqual([a.id]);
    const next = (await call('GET', `/leads?limit=1&sort=created_at&order=asc&cursor=${(first as unknown as { next_cursor: string }).next_cursor}`, await as(ws))).body as { items: LeadSummary[] };
    expect(next.items.map((l) => l.id)).toEqual([b.id]);

    const forged = Buffer.from(JSON.stringify([1, 'not-a-lead', null])).toString('base64url');
    const refused = await call('GET', `/leads?cursor=${forged}`, await as(ws));
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('INVALID_CURSOR');
  });

  it('draws the board as one column per stage with counts', async () => {
    const ws = await workspace('leads-board');
    const funnel = await defaultFunnel(ws);
    await lead(ws, '+14165550120');
    await lead(ws, '+14165550121');
    const res = await call('GET', '/leads/board?per_stage=1', await as(ws));
    expect(res.status).toBe(200);
    const board = res.body as unknown as LeadsBoardResponse;
    expect(board.funnel_id).toBe(funnel.id);
    expect(board.total).toBe(2);
    expect(board.columns.map((c) => c.stage_id)).toEqual(funnel.stages.map((s) => s.id));
    const entry = board.columns.find((c) => c.stage_id === funnel.entry_stage_id)!;
    expect(entry.count).toBe(2);
    expect(entry.leads).toHaveLength(1);
    expect(entry.next_cursor).not.toBeNull();
  });

  it('masks the phone for a viewer, never matches a viewer search on it, and refuses a viewer any write', async () => {
    const ws = await workspace('leads-viewer');
    const viewer = await addMember(ws.workspaceId, 'leads-viewer-v', 'viewer');
    const created = await lead(ws, '+14165550122', { first_name: 'Dan' });
    const read = (await call('GET', `/leads/${created.id}`, await as(ws, viewer.sub))).body as unknown as LeadDetail;
    expect(read.contact).toMatchObject({ phone: '+1••••••••22', phone_masked: true });
    expect(((await call('GET', '/leads?q=5550122', await as(ws, viewer.sub))).body as { total: number }).total).toBe(0);
    expect(((await call('GET', '/leads?q=dan', await as(ws, viewer.sub))).body as { total: number }).total).toBe(1);

    for (const [method, path, body] of [
      ['POST', '/leads', { phone: '+14165550123' }],
      ['PATCH', `/leads/${created.id}`, { tags: ['x'] }],
      ['POST', `/leads/${created.id}/notes`, { text: 'x' }],
      ['POST', '/leads/bulk', { action: 'add_tag', ids: [created.id], tag: 'x' }],
      ['DELETE', `/leads/${created.id}`, undefined],
    ] as const) {
      expect((await call(method, path, await as(ws, viewer.sub), body)).status, `${method} ${path}`).toBe(403);
    }
  });

  it('never shows another workspace its leads', async () => {
    const ws = await workspace('leads-isolation');
    const other = await workspace('leads-isolation-other');
    const created = await lead(ws, '+14165550124');
    expect((await call('GET', `/leads/${created.id}`, await as(other))).status).toBe(404);
    expect((await call('PATCH', `/leads/${created.id}`, await as(other), { tags: ['x'] })).status).toBe(404);
    expect(((await call('GET', '/leads', await as(other))).body as { total: number }).total).toBe(0);
  });
});

describe('bulk, export and delete', () => {
  it('applies a bulk move to the leads it can and reports the ones it cannot', async () => {
    const ws = await workspace('leads-bulk');
    const funnel = await defaultFunnel(ws);
    const a = await lead(ws, '+14165550125');
    const b = await lead(ws, '+14165550126');
    await call('PATCH', `/leads/${b.id}/stage`, await as(ws), { to_stage_id: stage(funnel, 'qualified').id });
    const res = await call('POST', '/leads/bulk', await as(ws), { action: 'move_stage', ids: [a.id, b.id], to_stage_id: stage(funnel, 'contacted').id });
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(res.body.skipped).toEqual([expect.objectContaining({ id: b.id, code: 'VALIDATION_FAILED' })]);

    const tag = await call('POST', '/leads/bulk', await as(ws), { action: 'add_tag', ids: [a.id, b.id], tag: 'follow-up' });
    expect(tag.body.updated).toBe(2);
    const again = await call('POST', '/leads/bulk', await as(ws), { action: 'add_tag', ids: [a.id, b.id], tag: 'follow-up' });
    expect(again.body.updated).toBe(0);
    expect(await adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action: 'lead.bulk_add_tag' } })).toBe(2);
  });

  it('lets only an owner or an admin delete, one by one or in bulk', async () => {
    const ws = await workspace('leads-delete');
    const editor = await addMember(ws.workspaceId, 'leads-delete-editor', 'editor');
    const a = await lead(ws, '+14165550127');
    const b = await lead(ws, '+14165550128');
    expect((await call('DELETE', `/leads/${a.id}`, await as(ws, editor.sub))).status).toBe(403);
    const bulk = await call('POST', '/leads/bulk', await as(ws, editor.sub), { action: 'delete', ids: [b.id] });
    expect(bulk.status).toBe(403);
    expect(bulk.body.code).toBe('FORBIDDEN_ROLE');

    expect((await call('DELETE', `/leads/${a.id}`, await as(ws))).body).toEqual({ deleted: true });
    expect((await call('GET', `/leads/${a.id}`, await as(ws))).status).toBe(404);
    expect(await adminDb.lead.findUnique({ where: { id: a.id } })).toMatchObject({ deletedAt: expect.any(Date) });
    // The person's open lead was deleted: they can be added again.
    expect((await create(ws, { phone: '+14165550127' })).status).toBe(201);
  });

  it('exports the filtered table as CSV with names, safe cells, and an audit row', async () => {
    const ws = await workspace('leads-export');
    await lead(ws, '+14165550129', { first_name: '=HYPERLINK("x")', company: 'Acme, Inc.' });
    await lead(ws, '+14165550130', { first_name: 'Other' });
    const res = await app.inject({
      method: 'POST',
      url: '/leads/export',
      headers: { ...(await as(ws)), 'content-type': 'application/json' },
      payload: JSON.stringify({ q: 'Acme' }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    const lines = res.body.trim().split('\r\n');
    expect(lines[0]!.startsWith('lead_id,first_name,last_name,phone')).toBe(true);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"\t=HYPERLINK(""x"")"');
    expect(lines[1]).toContain('"Acme, Inc."');
    expect(lines[1]).toContain('Inbound lead funnel');
    expect(await adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action: 'lead.exported' } })).toBe(1);
  });
});

describe('leads stored (CRM §11)', () => {
  /** Leads as an import would leave them, straight into the tables: 500 through the API is 500 requests. */
  async function fill(ws: TestWorkspace, funnel: FunnelResponse, count: number): Promise<string[]> {
    const phones = Array.from({ length: count }, (_, i) => `+1416556${String(i).padStart(4, '0')}`);
    await adminDb.contact.createMany({ data: phones.map((phoneE164) => ({ tenantId: ws.workspaceId, phoneE164 })) });
    const contacts = await adminDb.contact.findMany({ where: { tenantId: ws.workspaceId, phoneE164: { in: phones } }, select: { id: true } });
    await adminDb.lead.createMany({ data: contacts.map((c) => ({ tenantId: ws.workspaceId, contactId: c.id, funnelId: funnel.id, stageId: stage(funnel, 'new').id })) });
    return (await adminDb.lead.findMany({ where: { tenantId: ws.workspaceId }, select: { id: true }, orderBy: { createdAt: 'asc' } })).map((l) => l.id);
  }

  it('refuses the lead past the plan’s count, counts closed leads, and frees a place when one is deleted', async () => {
    const ws = await workspace('leads-stored', true, 'starter');
    const funnel = await defaultFunnel(ws);
    const ids = await fill(ws, funnel, 499);
    await adminDb.lead.update({ where: { id: ids[0]! }, data: { status: 'lost', lostReason: 'not_now', stageId: stage(funnel, 'lost').id } });
    await lead(ws, '+14165550301');
    expect((await call('GET', '/funnels', await as(ws))).body.usage).toMatchObject({ leads: 500 });

    const full = await create(ws, { phone: '+14165550302' });
    expect(full.status).toBe(400);
    expect(full.body.code).toBe('PLAN_LIMIT');
    expect(await adminDb.lead.count({ where: { tenantId: ws.workspaceId } })).toBe(500);

    expect((await call('DELETE', `/leads/${ids[1]!}`, await as(ws))).status).toBe(200);
    await lead(ws, '+14165550302');
  });

  it('refuses a hand-off that would store one lead too many, alone and in bulk', async () => {
    const ws = await workspace('leads-stored-handoff', true, 'growth');
    const funnel = await defaultFunnel(ws);
    const other = await secondFunnel(ws, 'outbound_list');
    const ids = await fill(ws, funnel, 500);
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' satisfies PlanTier } });

    const single = await call('POST', `/leads/${ids[0]!}/handoff`, await as(ws), { funnel_id: other.id });
    expect(single.body.code).toBe('PLAN_LIMIT');
    const bulk = await call('POST', '/leads/bulk', await as(ws), { action: 'handoff', ids: ids.slice(0, 2), funnel_id: other.id });
    expect(bulk.status).toBe(200);
    expect(bulk.body.updated).toBe(0);
    expect(bulk.body.skipped).toEqual(ids.slice(0, 2).map((id) => expect.objectContaining({ id, code: 'PLAN_LIMIT' })));
    expect(await adminDb.lead.count({ where: { tenantId: ws.workspaceId, funnelId: other.id } })).toBe(0);
  });
});

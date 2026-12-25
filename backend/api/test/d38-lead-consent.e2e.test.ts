import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FunnelResponse, LeadDetail, LeadsPage } from '@portal/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * Calling consent on a lead that exists (CRM §15, ADR 0053 §17): recorded with who agreed,
 * when, how and the evidence; removed by a `withdrawn` record beside the kept history; this
 * lead's alone; and never a call or a queued call.
 *
 * Needs Postgres, Redis and the seed (the funnel templates come from `pnpm db:seed`).
 */

let h: D5Harness;
let app: NestFastifyApplication;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let phoneNo = 0;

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
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'pro' } });
  if (leads) {
    await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true } } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  }
  return ws;
}

const as = (ws: TestWorkspace, sub = ws.sub) => auth(sub, ws.workspaceId);
const phone = () => `+1416555${String(2000 + ++phoneNo).slice(-4)}`;

async function lead(ws: TestWorkspace, extra: Record<string, unknown> = {}): Promise<LeadDetail> {
  const res = await call('POST', '/leads', await as(ws), { phone: phone(), full_name: 'Dana Whitfield', ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as unknown as LeadDetail;
}

const GIVEN = { source: 'phone_optin', given_by: 'Dana Whitfield', given_at: '2026-12-10T15:30:00.000Z', evidence: 'Said yes to a follow-up call when she rang the front desk.' };

async function record(ws: TestWorkspace, id: string, body: Record<string, unknown> = GIVEN, sub = ws.sub) {
  return call('POST', `/leads/${id}/consent`, await as(ws, sub), body);
}

async function withdraw(ws: TestWorkspace, id: string, body: Record<string, unknown> = {}, sub = ws.sub) {
  return call('POST', `/leads/${id}/consent/withdraw`, await as(ws, sub), body);
}

const records = (leadId: string) => adminDb.consentRecord.findMany({ where: { leadId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const audits = (ws: TestWorkspace, action: string) => adminDb.auditLog.findMany({ where: { tenantId: ws.workspaceId, action } });

/** Everything that could ring a person or line a call up for them. */
async function callFootprint(ws: TestWorkspace) {
  const [queue, attempts, outbound, calls, ledger] = await Promise.all([
    adminDb.callQueue.count({ where: { tenantId: ws.workspaceId } }),
    adminDb.dialAttempt.count({ where: { tenantId: ws.workspaceId } }),
    adminDb.outboundCall.count({ where: { tenantId: ws.workspaceId } }),
    adminDb.call.count({ where: { tenantId: ws.workspaceId } }),
    adminDb.creditLedger.count({ where: { tenantId: ws.workspaceId, reason: { in: ['call', 'transfer'] } } }),
  ]);
  return { queue, attempts, outbound, calls, ledger };
}

describe('exit check: recording calling consent on a lead', () => {
  it('keeps who agreed, when, how and the evidence, and who recorded it', async () => {
    const ws = await workspace('consent-record');
    const created = await lead(ws);
    expect(created.consent).toBeNull();

    const res = await record(ws, created.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const detail = res.body as unknown as LeadDetail;
    expect(detail.consent_source).toBe('phone_optin');
    expect(detail.consent_at).toBe(GIVEN.given_at);
    expect(detail.consent).toMatchObject({ source: 'phone_optin', given_by: 'Dana Whitfield', given_at: GIVEN.given_at, evidence: GIVEN.evidence, recorded_by_user_id: ws.userId });
    expect(detail.consent!.recorded_by_name).toBeTruthy();

    const rows = await records(created.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'granted', source: 'phone_optin', givenBy: 'Dana Whitfield', evidenceText: GIVEN.evidence, attestedByUserId: ws.userId, tenantId: ws.workspaceId, contactId: created.contact.id });
    expect(rows[0]!.capturedAt?.toISOString()).toBe(GIVEN.given_at);
  });

  it('shows on the timeline and in the audit log, without the evidence or the name in the audit row', async () => {
    const ws = await workspace('consent-audit');
    const created = await lead(ws);
    const detail = (await record(ws, created.id)).body as unknown as LeadDetail;
    expect(detail.timeline[0]).toMatchObject({ type: 'consent', actor_type: 'user', actor_user_id: ws.userId });
    expect(detail.timeline[0]!.payload).toMatchObject({ kind: 'granted', source: 'phone_optin', replaced: false });

    const rows = await audits(ws, 'lead.consent_recorded');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorUserId: ws.userId, targetType: 'lead', targetId: created.id });
    const meta = JSON.stringify(rows[0]!.metaJson);
    expect(meta).toContain('phone_optin');
    expect(meta).not.toContain('front desk');
    expect(meta).not.toContain('Whitfield');
  });

  it('places no call and queues none, and leaves the next action as it was', async () => {
    const ws = await workspace('consent-no-call');
    const created = await lead(ws);
    const before = await callFootprint(ws);
    const detail = (await record(ws, created.id)).body as unknown as LeadDetail;
    expect(await callFootprint(ws)).toEqual(before);
    expect(before).toEqual({ queue: 0, attempts: 0, outbound: 0, calls: 0, ledger: 0 });
    expect(detail.next_action_type).toBe(created.next_action_type);
    expect(detail.next_action_at).toBe(created.next_action_at);
    expect(detail.attempts).toBe(0);
    expect(detail.dial_paused).toBe(created.dial_paused);
  });

  it('works on a lead that came from HubSpot, and keeps its source', async () => {
    const ws = await workspace('consent-hubspot');
    const created = await lead(ws, { source: 'hubspot' });
    const detail = (await record(ws, created.id, { ...GIVEN, source: 'written' })).body as unknown as LeadDetail;
    expect(detail).toMatchObject({ source: 'hubspot', consent_source: 'written' });
  });

  it('adds a record each time and shows the newest; the earlier ones stay', async () => {
    const ws = await workspace('consent-again');
    const created = await lead(ws);
    await record(ws, created.id);
    const second = await record(ws, created.id, { source: 'written', given_by: 'D. Whitfield', given_at: '2026-12-12T09:00:00.000Z', evidence: 'Signed the intake form.' });
    expect(second.status).toBe(200);
    const detail = second.body as unknown as LeadDetail;
    expect(detail.consent).toMatchObject({ source: 'written', given_by: 'D. Whitfield', evidence: 'Signed the intake form.' });
    expect(detail.timeline[0]!.payload).toMatchObject({ kind: 'granted', replaced: true });
    const rows = await records(created.id);
    expect(rows.map((r) => r.source)).toEqual(['phone_optin', 'written']);
    expect(rows[0]!.evidenceText).toBe(GIVEN.evidence);
  });

  it('is on the leads list and its consent filter', async () => {
    const ws = await workspace('consent-list');
    const yes = await lead(ws);
    const no = await lead(ws);
    await record(ws, yes.id);
    const withConsent = (await call('GET', '/leads?consent=yes', await as(ws))).body as unknown as LeadsPage;
    expect(withConsent.items.map((l) => l.id)).toEqual([yes.id]);
    const without = (await call('GET', '/leads?consent=no', await as(ws))).body as unknown as LeadsPage;
    expect(without.items.map((l) => l.id)).toEqual([no.id]);
  });
});

describe('consent is one lead\'s', () => {
  it('leaves the same person\'s lead in another workflow with none', async () => {
    const ws = await workspace('consent-scope');
    const funnels = (await call('GET', '/funnels', await as(ws))).body.funnels as FunnelResponse[];
    const other = (await call('POST', '/funnels', await as(ws), { template_id: 'quote' })).body as unknown as FunnelResponse;
    const number = phone();
    const first = (await call('POST', '/leads', await as(ws), { phone: number, funnel_id: funnels[0]!.id })).body as unknown as LeadDetail;
    const second = (await call('POST', '/leads', await as(ws), { phone: number, funnel_id: other.id })).body as unknown as LeadDetail;
    expect(second.contact.id).toBe(first.contact.id);

    await record(ws, first.id);
    const untouched = (await call('GET', `/leads/${second.id}`, await as(ws))).body as unknown as LeadDetail;
    expect(untouched.consent_source).toBe('none');
    expect(untouched.consent).toBeNull();
    expect(await records(second.id)).toHaveLength(0);
  });
});

describe('removing consent', () => {
  it('adds a withdrawn record, sets the lead back to none and keeps the grant', async () => {
    const ws = await workspace('consent-withdraw');
    const created = await lead(ws);
    await record(ws, created.id);

    const res = await withdraw(ws, created.id, { reason: 'Recorded on the wrong person.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const detail = res.body as unknown as LeadDetail;
    expect(detail).toMatchObject({ consent_source: 'none', consent_at: null, consent: null });
    expect(detail.timeline[0]).toMatchObject({ type: 'consent' });
    expect(detail.timeline[0]!.payload).toMatchObject({ kind: 'withdrawn', source: 'phone_optin' });

    const rows = await records(created.id);
    expect(rows.map((r) => r.kind)).toEqual(['granted', 'withdrawn']);
    expect(rows[0]).toMatchObject({ givenBy: 'Dana Whitfield', evidenceText: GIVEN.evidence });
    expect(rows[1]).toMatchObject({ evidenceText: 'Recorded on the wrong person.', attestedByUserId: ws.userId });
    expect(await audits(ws, 'lead.consent_withdrawn')).toHaveLength(1);

    const listed = (await call('GET', '/leads?consent=yes', await as(ws))).body as unknown as LeadsPage;
    expect(listed.items).toHaveLength(0);
  });

  it('cancels a call that was queued for the lead', async () => {
    const ws = await workspace('consent-withdraw-queue');
    const created = await lead(ws);
    await record(ws, created.id);
    // Nothing of ours queues a call yet; the row stands for the dialer's.
    const queued = await adminDb.callQueue.create({ data: { tenantId: ws.workspaceId, leadId: created.id, dueAt: new Date(), state: 'queued' } });
    await withdraw(ws, created.id);
    expect((await adminDb.callQueue.findUniqueOrThrow({ where: { id: queued.id } })).state).toBe('cancelled');
  });

  it('changes nothing for a lead with no consent', async () => {
    const ws = await workspace('consent-withdraw-none');
    const created = await lead(ws);
    const res = await withdraw(ws, created.id);
    expect(res.status).toBe(200);
    expect(await records(created.id)).toHaveLength(0);
    expect(await audits(ws, 'lead.consent_withdrawn')).toHaveLength(0);
  });

  it('can be recorded again afterwards', async () => {
    const ws = await workspace('consent-rerecord');
    const created = await lead(ws);
    await record(ws, created.id);
    await withdraw(ws, created.id);
    const detail = (await record(ws, created.id, { ...GIVEN, source: 'web_form' })).body as unknown as LeadDetail;
    expect(detail.consent).toMatchObject({ source: 'web_form' });
    expect((await records(created.id)).map((r) => r.kind)).toEqual(['granted', 'withdrawn', 'granted']);
  });
});

describe('the history cannot be rewritten', () => {
  it('refuses an update or a delete of a consent record, even on the connection that crosses workspaces', async () => {
    const ws = await workspace('consent-append-only');
    const created = await lead(ws);
    await record(ws, created.id);
    const [row] = await records(created.id);
    await expect(adminDb.consentRecord.update({ where: { id: row!.id }, data: { evidenceText: 'changed' } })).rejects.toThrow();
    await expect(adminDb.consentRecord.delete({ where: { id: row!.id } })).rejects.toThrow();
    expect((await records(created.id))[0]!.evidenceText).toBe(GIVEN.evidence);
  });
});

describe('what a request is refused for', () => {
  it('is for owners, admins and editors: a viewer records and removes nothing', async () => {
    const ws = await workspace('consent-roles');
    const created = await lead(ws);
    const viewer = await addMember(ws.workspaceId, 'consent-viewer', 'viewer');
    const editor = await addMember(ws.workspaceId, 'consent-editor', 'editor');

    const refused = await record(ws, created.id, GIVEN, viewer.sub);
    expect(refused.status).toBe(403);
    expect(await records(created.id)).toHaveLength(0);

    expect((await record(ws, created.id, GIVEN, editor.sub)).status).toBe(200);
    expect((await withdraw(ws, created.id, {}, viewer.sub)).status).toBe(403);
    expect((await records(created.id)).map((r) => r.kind)).toEqual(['granted']);
    expect((await records(created.id))[0]!.attestedByUserId).toBe(editor.userId);
  });

  it('refuses a future date, "none", a way we do not know, and a missing name, date or evidence', async () => {
    const ws = await workspace('consent-invalid');
    const created = await lead(ws);
    const future = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const bad: Array<[Record<string, unknown>, string]> = [
      [{ ...GIVEN, given_at: future }, 'given_at'],
      [{ ...GIVEN, source: 'none' }, 'source'],
      [{ ...GIVEN, source: 'hubspot' }, 'source'],
      [{ ...GIVEN, given_by: '   ' }, 'given_by'],
      [{ ...GIVEN, evidence: '' }, 'evidence'],
      [{ source: GIVEN.source, given_by: GIVEN.given_by, evidence: GIVEN.evidence }, 'given_at'],
      [{ ...GIVEN, given_at: 'yesterday' }, 'given_at'],
      [{ ...GIVEN, evidence: 'x'.repeat(501) }, 'evidence'],
    ];
    for (const [body, field] of bad) {
      const res = await record(ws, created.id, body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(res.body.code).toBe('VALIDATION_FAILED');
      expect((res.body.fields as Array<{ field: string }>).map((f) => f.field)).toContain(field);
    }
    expect(await records(created.id)).toHaveLength(0);
    expect((await adminDb.lead.findUniqueOrThrow({ where: { id: created.id } })).consentSource).toBe('none');
  });

  it('refuses a person on the do-not-call list', async () => {
    const ws = await workspace('consent-dnc');
    const created = await lead(ws);
    expect((await call('POST', `/leads/${created.id}/dnc`, await as(ws), {})).status).toBe(200);
    const res = await record(ws, created.id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('DNC_LISTED');
    expect(await records(created.id)).toHaveLength(0);
  });

  it('consent recorded while the number is being listed never outlasts the listing', async () => {
    const ws = await workspace('consent-dnc-race');
    for (let round = 0; round < 6; round += 1) {
      const created = await lead(ws, { phone: `+1416555${String(7100 + round)}` });
      const [granted, listed] = await Promise.all([record(ws, created.id), call('POST', `/leads/${created.id}/dnc`, await as(ws), {})]);
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      expect([200, 409]).toContain(granted.status);
      expect(await adminDb.lead.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ consentSource: 'none', consentAt: null });
      // Sorted: `created_at` is each transaction's start, so the two rows can come in either order.
      const kinds = (await records(created.id)).map((r) => r.kind).sort();
      expect(kinds).toEqual(granted.status === 200 ? ['granted', 'withdrawn'] : []);
    }
  });

  it('answers 404 for another workspace\'s lead, a deleted lead and an id that is not one', async () => {
    const ws = await workspace('consent-mine');
    const other = await workspace('consent-theirs');
    const theirs = await lead(other);
    const gone = await lead(ws);
    expect((await call('DELETE', `/leads/${gone.id}`, await as(ws))).status).toBe(200);

    for (const id of [theirs.id, gone.id, 'not-an-id']) {
      expect((await record(ws, id)).status).toBe(404);
      expect((await withdraw(ws, id)).status).toBe(404);
    }
    expect(await records(theirs.id)).toHaveLength(0);
    expect((await adminDb.lead.findUniqueOrThrow({ where: { id: theirs.id } })).consentSource).toBe('none');
  });

  it('is behind the leads flag', async () => {
    const ws = await workspace('consent-flag-off', false);
    const res = await record(ws, '00000000-0000-4000-8000-000000000000');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('LEADS_DISABLED');
  });
});

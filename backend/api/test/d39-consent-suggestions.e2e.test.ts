import { randomUUID } from 'node:crypto';
import { type Prisma, adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { LeadDetail } from '@portal/schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CallRetentionService } from '../src/modules/calls/call-retention.service';
import { PlatformConfigService } from '../src/modules/config';
import { LeadPostcallService } from '../src/modules/leads';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * Calling consent heard on a call, as a suggestion a member confirms (ADR 0053 §18): the
 * after-call read only ever writes a `pending` suggestion; a member's confirmation is what
 * writes the consent record, with the words heard; a withdrawal, a do-not-call entry or a lead
 * that is gone ends what was waiting, for good; nothing here places or queues a call.
 *
 * The scripted provider reads "Agent: … call you …?" answered by the caller's "Yes …" as
 * consent, as a model might. Needs Postgres, Redis and the seed.
 */

let h: D5Harness;
let app: NestFastifyApplication;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let postcall: LeadPostcallService;

const OUR_NUMBER = '+16475550100';
const ASKED = 'May we call you back about your quote next week?';
const AGREED = `Agent: Thank you for calling Maple Dental, how can I help?\nUser: Hi, I am looking for a quote for a new kitchen.\nAgent: ${ASKED}\nUser: Yes, please do.`;
const NO_CONSENT = 'Agent: Thank you for calling Maple Dental, how can I help?\nUser: Hi, I am looking for a quote for a new kitchen.\nAgent: Of course. Who am I speaking with?\nUser: Maria Lopez.';

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  postcall = app.get(LeadPostcallService);
  for (const key of ['leads_auto_apply', 'leads_consent_suggestions']) {
    await adminDb.featureFlag.upsert({ where: { key }, update: {}, create: { key, defaultOn: false, rolloutPct: 0 } });
  }
});

beforeEach(() => h.provider.reset());

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

async function workspace(label: string, opts: { suggestions?: boolean } = {}): Promise<TestWorkspace> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'growth', timezone: 'America/Toronto' } });
  await adminDb.tenantOverride.create({ data: { tenantId: ws.workspaceId, flagsJson: { leads: true, leads_consent_suggestions: opts.suggestions !== false } } });
  await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  return ws;
}

const as = (ws: TestWorkspace, sub = ws.sub) => auth(sub, ws.workspaceId);

async function lead(ws: TestWorkspace, phone: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await call('POST', '/leads', await as(ws), { phone, full_name: 'Maria Lopez', ...over });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as unknown as LeadDetail).id;
}

async function inbound(ws: TestWorkspace, from: string, transcript = AGREED, over: Partial<Prisma.CallUncheckedCreateInput> = {}): Promise<string> {
  const id = `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const endedAt = new Date();
  await adminDb.call.create({
    data: { id, tenantId: ws.workspaceId, channel: 'phone', direction: 'inbound', status: 'analyzed', fromNumber: from, toNumber: OUR_NUMBER, startedAt: new Date(endedAt.getTime() - 60_000), endedAt, durationS: 60, transcriptText: transcript, ...over },
  });
  return id;
}

const row = (id: string) => adminDb.lead.findUniqueOrThrow({ where: { id } });
const suggestions = (leadId: string) => adminDb.consentSuggestion.findMany({ where: { leadId }, orderBy: { createdAt: 'asc' } });
const records = (leadId: string) => adminDb.consentRecord.findMany({ where: { leadId }, orderBy: { createdAt: 'asc' } });
const detail = async (ws: TestWorkspace, id: string, sub = ws.sub) => (await call('GET', `/leads/${id}`, await as(ws, sub))).body as unknown as LeadDetail;
const confirm = async (ws: TestWorkspace, id: string, sid: string, sub = ws.sub) => call('POST', `/leads/${id}/consent-suggestions/${sid}/confirm`, await as(ws, sub), {});
const reject = async (ws: TestWorkspace, id: string, sid: string, body: Record<string, unknown> = {}, sub = ws.sub) => call('POST', `/leads/${id}/consent-suggestions/${sid}/reject`, await as(ws, sub), body);

async function footprint(ws: TestWorkspace) {
  const tenantId = ws.workspaceId;
  return {
    queue: await adminDb.callQueue.count({ where: { tenantId } }),
    dials: await adminDb.dialAttempt.count({ where: { tenantId } }),
    outbound: await adminDb.outboundCall.count({ where: { tenantId } }),
    calls: await adminDb.call.count({ where: { tenantId } }),
    ledger: await adminDb.creditLedger.count({ where: { tenantId, reason: { in: ['call', 'transfer'] } } }),
  };
}

/** A lead with one suggestion waiting. */
async function suggested(label: string, phone: string): Promise<{ ws: TestWorkspace; leadId: string; callId: string; sid: string }> {
  const ws = await workspace(label);
  const leadId = await lead(ws, phone);
  const callId = await inbound(ws, phone);
  expect(await postcall.process(callId)).toMatchObject({ outcome: 'processed', leadId });
  const [s] = await suggestions(leadId);
  expect(s).toMatchObject({ status: 'pending', callId });
  return { ws, leadId, callId, sid: s!.id };
}

describe('the after-call read suggests, and grants nothing', () => {
  it('writes one pending suggestion with the caller’s words, the question, the call and its time, and no consent', async () => {
    const { ws, leadId, callId } = await suggested('cs-suggest', '+14165550501');
    const [s] = await suggestions(leadId);
    const ended = (await adminDb.call.findUniqueOrThrow({ where: { id: callId } })).endedAt!;
    expect(s).toMatchObject({ status: 'pending', callId, agentQuestion: ASKED, callerWords: 'Yes, please do.', callerNumber: '+14165550501', resolvedBy: null, consentRecordId: null });
    expect(s!.callAt.getTime()).toBe(ended.getTime());
    expect(s!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    expect(await row(leadId)).toMatchObject({ consentSource: 'none', consentAt: null });
    expect(await records(leadId)).toHaveLength(0);
    const read = await detail(ws, leadId);
    expect(read).toMatchObject({ consent: null, consent_source: 'none', consent_suggested: true });
    expect(read.consent_suggestion).toMatchObject({ call_id: callId, agent_question: ASKED, caller_words: 'Yes, please do.', caller_number: '+14165550501' });
    expect(read.timeline.some((t) => t.type === 'consent' && (t.payload as { kind?: string }).kind === 'suggested')).toBe(true);
    const list = await call('GET', '/leads', await as(ws));
    expect((list.body.items as LeadDetail[])[0]).toMatchObject({ id: leadId, consent_suggested: true });
  });

  it('suggests nothing with the flag off, for a call with no agreement, or when the model quotes words the caller never said', async () => {
    const off = await workspace('cs-flag-off', { suggestions: false });
    const offLead = await lead(off, '+14165550502');
    await postcall.process(await inbound(off, '+14165550502'));
    expect(await suggestions(offLead)).toHaveLength(0);

    const ws = await workspace('cs-none');
    const leadId = await lead(ws, '+14165550503');
    await postcall.process(await inbound(ws, '+14165550503', NO_CONSENT));
    expect(await suggestions(leadId)).toHaveLength(0);

    // The agent's own offer, with no agreement from the caller, read by a model as consent.
    const second = await lead(ws, '+14165550504');
    h.provider.push({ kind: 'ok_reading', value: { attempt_outcome: 'reached', summary: 's', sentiment: 'neutral', field_updates: [], objections: [], dnc_requested: false, consent: { agent_question: ASKED, caller_reply: 'you can call me any time' }, stage_decision: { decision: 'stay', to_stage: '', confidence: 0.5, evidence: [], reason: '', lost_reason: '', stuck_blocker: '' } } });
    await postcall.process(await inbound(ws, '+14165550504', `Agent: ${ASKED}\nUser: I would rather not, thanks.`));
    expect(await suggestions(second)).toHaveLength(0);
    expect(await adminDb.consentRecord.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });

  it('suggests nothing for a lead that already holds consent, a number on the do-not-call list, or a call that asks not to be called', async () => {
    const ws = await workspace('cs-not-needed');
    const has = await lead(ws, '+14165550505', { consent_source: 'web_form' });
    await postcall.process(await inbound(ws, '+14165550505'));
    expect(await suggestions(has)).toHaveLength(0);

    const listed = await lead(ws, '+14165550506');
    await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: '+14165550506', source: 'manual' } });
    await postcall.process(await inbound(ws, '+14165550506'));
    expect(await suggestions(listed)).toHaveLength(0);

    const asks = await lead(ws, '+14165550507');
    await postcall.process(await inbound(ws, '+14165550507', `${AGREED}\nAgent: Anything else?\nUser: Actually, do not call me again.`));
    expect(await suggestions(asks)).toHaveLength(0);
    expect(await row(asks)).toMatchObject({ consentSource: 'none' });
  });

  it('a replayed call adds nothing, and a newer call’s suggestion replaces the one waiting', async () => {
    const { ws, leadId, callId, sid } = await suggested('cs-dupes', '+14165550508');
    expect(await postcall.process(callId)).toEqual({ outcome: 'skipped', why: 'processed' });
    expect(await suggestions(leadId)).toHaveLength(1);

    const later = await inbound(ws, '+14165550508');
    await postcall.process(later);
    const all = await suggestions(leadId);
    expect(all).toHaveLength(2);
    expect(all.find((s) => s.id === sid)).toMatchObject({ status: 'cancelled', cancelReason: 'superseded' });
    expect(all.find((s) => s.callId === later)).toMatchObject({ status: 'pending' });
  });

  it('creates no call, queue entry, dial or charge', async () => {
    const ws = await workspace('cs-no-call');
    const leadId = await lead(ws, '+14165550509');
    const callId = await inbound(ws, '+14165550509');
    const before = await footprint(ws);
    await postcall.process(callId);
    const [s] = await suggestions(leadId);
    expect((await confirm(ws, leadId, s!.id)).status).toBe(200);
    expect(await footprint(ws)).toEqual(before);
    expect(await row(leadId)).toMatchObject({ nextActionType: 'none' });
  });
});

describe('a member confirms or rejects', () => {
  it('confirming writes the granted record with the words heard, the call and the member, and the lead shows it', async () => {
    const { ws, leadId, callId, sid } = await suggested('cs-confirm', '+14165550511');
    const res = await confirm(ws, leadId, sid);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const [record] = await records(leadId);
    expect(record).toMatchObject({ kind: 'granted', source: 'call', callId, givenBy: 'Maria Lopez', attestedByUserId: ws.userId });
    expect(record!.evidenceText).toContain(ASKED);
    expect(record!.evidenceText).toContain('Yes, please do.');
    const [s] = await suggestions(leadId);
    expect(s).toMatchObject({ status: 'confirmed', resolvedBy: ws.userId, consentRecordId: record!.id });
    expect(await row(leadId)).toMatchObject({ consentSource: 'call' });

    const read = res.body as unknown as LeadDetail;
    expect(read).toMatchObject({ consent_source: 'call', consent_suggested: false, consent_suggestion: null });
    expect(read.consent).toMatchObject({ source: 'call', given_by: 'Maria Lopez', recorded_by_user_id: ws.userId });
    expect(read.consent!.evidence).toContain('Yes, please do.');

    const audit = await adminDb.auditLog.findFirst({ where: { tenantId: ws.workspaceId, action: 'lead.consent_confirmed' } });
    expect(audit).toMatchObject({ actorUserId: ws.userId, targetId: leadId });
    expect(JSON.stringify(audit!.metaJson)).not.toContain('please do');
  });

  it('a second confirmation, by anyone, is refused and writes no second record', async () => {
    const { ws, leadId, sid } = await suggested('cs-twice', '+14165550512');
    const editor = await addMember(ws.workspaceId, 'cs-twice-editor', 'editor');
    const both = await Promise.all([confirm(ws, leadId, sid), confirm(ws, leadId, sid, editor.sub)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.code).toBe('CONSENT_SUGGESTION_SETTLED');
    expect(await records(leadId)).toHaveLength(1);
    expect((await confirm(ws, leadId, sid)).status).toBe(409);
    expect((await reject(ws, leadId, sid)).status).toBe(409);
  });

  it('rejecting closes it, changes no consent, and it cannot be confirmed afterwards', async () => {
    const { ws, leadId, sid } = await suggested('cs-reject', '+14165550513');
    const res = await reject(ws, leadId, sid, { reason: 'She meant her husband.' });
    expect(res.status).toBe(200);
    expect((await suggestions(leadId))[0]).toMatchObject({ status: 'rejected', rejectReason: 'She meant her husband.', resolvedBy: ws.userId });
    expect(await records(leadId)).toHaveLength(0);
    expect(await row(leadId)).toMatchObject({ consentSource: 'none' });
    expect((await confirm(ws, leadId, sid)).status).toBe(409);
    expect(await adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action: 'lead.consent_suggestion_rejected' } })).toBe(1);
  });

  it('is for owners, admins and editors; a viewer sees the number masked and resolves nothing', async () => {
    const { ws, leadId, sid } = await suggested('cs-roles', '+14165550514');
    const viewer = await addMember(ws.workspaceId, 'cs-viewer', 'viewer');
    const editor = await addMember(ws.workspaceId, 'cs-editor', 'editor');
    expect((await confirm(ws, leadId, sid, viewer.sub)).status).toBe(403);
    expect((await reject(ws, leadId, sid, {}, viewer.sub)).status).toBe(403);
    expect((await detail(ws, leadId, viewer.sub)).consent_suggestion!.caller_number).not.toBe('+14165550514');
    expect((await confirm(ws, leadId, sid, editor.sub)).status).toBe(200);
    expect((await records(leadId))[0]!.attestedByUserId).toBe(editor.userId);
  });

  it('another workspace finds nothing, and a malformed or foreign id is a 404', async () => {
    const { ws, leadId, sid } = await suggested('cs-isolation', '+14165550515');
    const other = await workspace('cs-isolation-other');
    const otherLead = await lead(other, '+14165550516');
    expect((await confirm(other, leadId, sid)).status).toBe(404);
    expect((await confirm(other, otherLead, sid)).status).toBe(404);
    expect((await confirm(ws, leadId, 'not-an-id')).status).toBe(404);
    expect((await confirm(ws, leadId, randomUUID())).status).toBe(404);
    expect((await suggestions(leadId))[0]).toMatchObject({ status: 'pending' });
  });

  it('with suggestions switched off a waiting one is not shown or acted on, and is back when they return', async () => {
    const { ws, leadId, sid } = await suggested('cs-flag-off', '+14165550518');
    const flag = async (on: boolean) => {
      await adminDb.tenantOverride.update({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: true, leads_consent_suggestions: on } } });
      await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    };
    await flag(false);
    expect((await detail(ws, leadId)).consent_suggestion).toBeNull();
    expect((await confirm(ws, leadId, sid)).status).toBe(404);
    expect((await reject(ws, leadId, sid)).status).toBe(404);
    expect((await suggestions(leadId))[0]).toMatchObject({ status: 'pending' });
    expect(await records(leadId)).toHaveLength(0);

    await flag(true);
    expect((await detail(ws, leadId)).consent_suggestion).toMatchObject({ id: sid });
    expect((await confirm(ws, leadId, sid)).status).toBe(200);
  });

  it('answers LEADS_DISABLED with the module off', async () => {
    const { ws, leadId, sid } = await suggested('cs-disabled', '+14165550517');
    await adminDb.tenantOverride.update({ where: { tenantId: ws.workspaceId }, data: { flagsJson: { leads: false } } });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    const res = await confirm(ws, leadId, sid);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('LEADS_DISABLED');
  });
});

describe('what ends a waiting suggestion, for good', () => {
  it('a withdrawal after the call cancels it, and consent recorded again later does not bring it back', async () => {
    const ws = await workspace('cs-withdrawn');
    const leadId = await lead(ws, '+14165550521');
    // Consent by hand, then the call, then the consent is taken back: the call's suggestion must not restore it.
    const callId = await inbound(ws, '+14165550521');
    await postcall.process(callId);
    const [s] = await suggestions(leadId);
    const given = { source: 'written', given_by: 'Maria Lopez', given_at: new Date(Date.now() - 86_400_000).toISOString(), evidence: 'Signed form.' };
    expect((await call('POST', `/leads/${leadId}/consent`, await as(ws), given)).status).toBe(200);
    expect((await call('POST', `/leads/${leadId}/consent/withdraw`, await as(ws), {})).status).toBe(200);

    expect((await suggestions(leadId))[0]).toMatchObject({ status: 'cancelled', cancelReason: 'withdrawn' });
    const res = await confirm(ws, leadId, s!.id);
    expect(res.status).toBe(409);
    expect(await row(leadId)).toMatchObject({ consentSource: 'none' });
    expect((await records(leadId)).filter((r) => r.kind === 'granted' && r.source === 'call')).toHaveLength(0);
    expect((await detail(ws, leadId)).consent_suggestion).toBeNull();
  });

  it('a do-not-call entry cancels it, takes back the consent the lead showed, and confirm is refused', async () => {
    const { ws, leadId, sid } = await suggested('cs-dnc', '+14165550522');
    const other = await lead(ws, '+14165550523', { consent_source: 'web_form' });
    expect((await call('POST', `/leads/${leadId}/dnc`, await as(ws), {})).status).toBe(200);
    expect((await suggestions(leadId))[0]).toMatchObject({ status: 'cancelled', cancelReason: 'dnc' });
    expect((await confirm(ws, leadId, sid)).status).toBe(409);
    expect(await records(leadId)).toHaveLength(0);

    // Decision 5: a lead that showed consent loses it when its number goes on the list, with a withdrawn record.
    expect((await call('POST', `/leads/${other}/dnc`, await as(ws), {})).status).toBe(200);
    expect(await row(other)).toMatchObject({ consentSource: 'none', consentAt: null });
    expect((await records(other)).map((r) => r.kind)).toEqual(['granted', 'withdrawn']);
    expect((await detail(ws, other)).timeline.some((t) => t.type === 'consent' && (t.payload as { via?: string }).via === 'dnc')).toBe(true);
  });

  it('a number listed from Settings (not from the lead) does the same', async () => {
    const { ws, leadId, sid } = await suggested('cs-dnc-settings', '+14165550524');
    await adminDb.dncEntry.create({ data: { tenantId: ws.workspaceId, e164: '+14165550524', source: 'manual' } });
    expect((await suggestions(leadId))[0]).toMatchObject({ status: 'cancelled', cancelReason: 'dnc' });
    // Taken off the list again: the cancelled suggestion stays cancelled.
    await adminDb.dncEntry.deleteMany({ where: { tenantId: ws.workspaceId, e164: '+14165550524' } });
    expect((await confirm(ws, leadId, sid)).status).toBe(409);
    expect(await row(leadId)).toMatchObject({ consentSource: 'none' });
  });

  it('a do-not-call request on a later call cancels it and leaves one withdrawn record', async () => {
    const ws = await workspace('cs-dnc-call');
    const leadId = await lead(ws, '+14165550525', { consent_source: 'web_form' });
    await postcall.process(await inbound(ws, '+14165550525', 'Agent: Hello, how can I help?\nUser: Please do not call me again.'));
    expect(await row(leadId)).toMatchObject({ consentSource: 'none', status: 'lost' });
    expect((await records(leadId)).filter((r) => r.kind === 'withdrawn')).toHaveLength(1);
  });

  it('deleting the lead cancels it', async () => {
    const { ws, leadId, sid } = await suggested('cs-deleted', '+14165550526');
    expect((await call('DELETE', `/leads/${leadId}`, await as(ws))).status).toBe(200);
    expect((await suggestions(leadId))[0]).toMatchObject({ status: 'cancelled', cancelReason: 'lead_gone' });
    expect((await confirm(ws, leadId, sid)).status).toBe(404);
  });

  it('an expired suggestion is not shown and cannot be confirmed', async () => {
    const { ws, leadId, sid } = await suggested('cs-expired', '+14165550527');
    await adminDb.consentSuggestion.update({ where: { id: sid }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await detail(ws, leadId)).toMatchObject({ consent_suggestion: null, consent_suggested: false });
    expect((await confirm(ws, leadId, sid)).status).toBe(409);
    expect(await records(leadId)).toHaveLength(0);
  });
});

describe('held by the database', () => {
  it('a settled suggestion cannot be made pending or confirmed again, even by the admin role', async () => {
    const { ws, leadId, sid } = await suggested('cs-db-settled', '+14165550531');
    expect((await reject(ws, leadId, sid)).status).toBe(200);
    await expect(adminDb.consentSuggestion.update({ where: { id: sid }, data: { status: 'pending' } })).rejects.toThrow();
    await expect(adminDb.consentSuggestion.update({ where: { id: sid }, data: { status: 'confirmed' } })).rejects.toThrow();
  });

  it('a granted consent record from a call must name a member, and "confirmed" must carry its record', async () => {
    const { ws, leadId, sid } = await suggested('cs-db-attested', '+14165550532');
    const contactId = (await row(leadId)).contactId;
    await expect(adminDb.consentRecord.create({ data: { tenantId: ws.workspaceId, contactId, leadId, kind: 'granted', source: 'call' } })).rejects.toThrow();
    await expect(adminDb.consentSuggestion.update({ where: { id: sid }, data: { status: 'confirmed' } })).rejects.toThrow();
    expect((await suggestions(leadId))[0]).toMatchObject({ status: 'pending' });
  });
});

describe('retention (§17)', () => {
  it('a waiting suggestion goes with its transcript; a confirmed one keeps the words on the consent record', async () => {
    const waiting = await suggested('cs-purge-waiting', '+14165550541');
    const done = await suggested('cs-purge-confirmed', '+14165550542');
    expect((await confirm(done.ws, done.leadId, done.sid)).status).toBe(200);
    for (const s of [waiting, done]) {
      await adminDb.tenant.update({ where: { id: s.ws.workspaceId }, data: { retentionDays: 30 } });
      await adminDb.call.update({ where: { id: s.callId }, data: { endedAt: new Date(Date.now() - 40 * 86_400_000), createdAt: new Date(Date.now() - 40 * 86_400_000) } });
    }
    await app.get(CallRetentionService).purgeExpired();

    expect((await suggestions(waiting.leadId))[0]).toMatchObject({ status: 'expired', agentQuestion: null, callerWords: null });
    expect((await confirm(waiting.ws, waiting.leadId, waiting.sid)).status).toBe(409);
    expect((await suggestions(done.leadId))[0]).toMatchObject({ status: 'confirmed', agentQuestion: null, callerWords: null });
    expect((await records(done.leadId))[0]!.evidenceText).toContain('Yes, please do.');
    expect((await detail(done.ws, done.leadId)).consent!.evidence).toContain('Yes, please do.');
  });
});

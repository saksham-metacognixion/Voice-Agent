import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminDb, appDb, asWorkspace, createWorkspace, ownerDb, type Workspace } from './fixtures.js';

/**
 * The Leads tables (ADR 0053 §4): the rules the database holds whatever the service does.
 * History that cannot be rewritten, one open lead per person per funnel, one live queue
 * entry per lead, and the shape of a funnel.
 */

let ws: Workspace;

beforeAll(async () => {
  ws = await createWorkspace('leads');
});

afterAll(async () => {
  await Promise.all([ownerDb.$disconnect(), appDb.$disconnect(), adminDb.$disconnect()]);
});

const DENIED = /permission denied|append_only_violation/i;

describe('stage_history, lead_activities and consent_records are append-only', () => {
  it('accepts new rows from the customer path', async () => {
    const rows = await asWorkspace(ws.tenantId, async (db) => ({
      history: await db.stageHistory.create({
        data: { tenantId: ws.tenantId, leadId: ws.leadId, funnelId: ws.funnelId, fromStageId: ws.stageId, toStageId: ws.wonStageId, decision: 'manual', actorType: 'user', actorUserId: ws.userId },
      }),
      activity: await db.leadActivity.create({ data: { tenantId: ws.tenantId, leadId: ws.leadId, type: 'note', actorType: 'user', payloadJson: { text: 'Called, asked for Friday' } } }),
      consent: await db.consentRecord.create({ data: { tenantId: ws.tenantId, contactId: ws.contactId, kind: 'withdrawn', source: 'call' } }),
    }));
    expect(rows.history.decision).toBe('manual');
    expect(rows.activity.type).toBe('note');
    expect(rows.consent.kind).toBe('withdrawn');
  });

  it.each([
    ['stage_history', (db: typeof appDb) => db.stageHistory.updateMany({ where: { id: ws.stageHistoryId }, data: { reason: 'rewritten' } }), (db: typeof appDb) => db.stageHistory.deleteMany({ where: { id: ws.stageHistoryId } })],
    ['lead_activities', (db: typeof appDb) => db.leadActivity.updateMany({ where: { id: ws.leadActivityId }, data: { type: 'note' } }), (db: typeof appDb) => db.leadActivity.deleteMany({ where: { id: ws.leadActivityId } })],
    ['consent_records', (db: typeof appDb) => db.consentRecord.updateMany({ where: { id: ws.consentRecordId }, data: { source: 'written' } }), (db: typeof appDb) => db.consentRecord.deleteMany({ where: { id: ws.consentRecordId } })],
  ] as const)('%s: the customer connection can neither update nor delete', async (_table, update, remove) => {
    await expect(asWorkspace(ws.tenantId, (db) => update(db))).rejects.toThrow(DENIED);
    await expect(asWorkspace(ws.tenantId, (db) => remove(db))).rejects.toThrow(DENIED);
  });

  it.each(['stage_history', 'lead_activities', 'consent_records'])('%s: refuses DELETE even from the schema owner', async (table) => {
    await expect(ownerDb.$executeRawUnsafe(`DELETE FROM "${table}" WHERE tenant_id = '${ws.tenantId}'`)).rejects.toThrow(/append_only_violation/i);
  });

  it('refuses a rewritten decision, stage or evidence from the admin connection and the owner', async () => {
    await expect(adminDb.stageHistory.update({ where: { id: ws.stageHistoryId }, data: { decision: 'advance' } })).rejects.toThrow(/append_only_violation/i);
    await expect(adminDb.stageHistory.update({ where: { id: ws.stageHistoryId }, data: { toStageId: ws.wonStageId } })).rejects.toThrow(/append_only_violation/i);
    await expect(adminDb.stageHistory.update({ where: { id: ws.stageHistoryId }, data: { evidenceJson: ['something else was said'] } })).rejects.toThrow(/append_only_violation/i);
    await expect(ownerDb.$executeRawUnsafe(`UPDATE stage_history SET reason = 'edited' WHERE id = '${ws.stageHistoryId}'`)).rejects.toThrow(/append_only_violation/i);
    await expect(adminDb.leadActivity.update({ where: { id: ws.leadActivityId }, data: { payloadJson: { row: 2 } } })).rejects.toThrow(/append_only_violation/i);
    await expect(adminDb.leadActivity.update({ where: { id: ws.leadActivityId }, data: { type: 'note' } })).rejects.toThrow(/append_only_violation/i);
  });

  it('lets the admin connection clear what quotes a caller, and nothing else (§17 retention)', async () => {
    await ownerDb.$executeRawUnsafe(`UPDATE stage_history SET evidence_json = NULL, reason = NULL WHERE id = '${ws.stageHistoryId}'`);
    const history = await ownerDb.stageHistory.findUniqueOrThrow({ where: { id: ws.stageHistoryId } });
    expect(history.evidenceJson).toBeNull();
    expect(history.reason).toBeNull();
    expect(history.decision).toBe('entry');

    await ownerDb.$executeRawUnsafe(`UPDATE lead_activities SET payload_json = NULL WHERE id = '${ws.leadActivityId}'`);
    const activity = await ownerDb.leadActivity.findUniqueOrThrow({ where: { id: ws.leadActivityId } });
    expect(activity.payloadJson).toBeNull();
    expect(activity.type).toBe('import');
  });

  it('never lets a consent record change, from any connection', async () => {
    await expect(adminDb.consentRecord.updateMany({ where: { id: ws.consentRecordId }, data: { evidenceText: null } })).rejects.toThrow(DENIED);
    await expect(ownerDb.$executeRawUnsafe(`UPDATE consent_records SET evidence_text = NULL WHERE id = '${ws.consentRecordId}'`)).rejects.toThrow(/append_only_violation/i);
  });
});

describe('a lead', () => {
  it('is the only open lead of its contact in its funnel', async () => {
    const second = () => adminDb.lead.create({ data: { tenantId: ws.tenantId, contactId: ws.contactId, funnelId: ws.funnelId, stageId: ws.stageId } });
    await expect(second()).rejects.toThrow(/leads_one_live_per_contact_funnel_idx|Unique constraint/i);
  });

  it('still holds its place while parked: never reached, or a number that does not work', async () => {
    const contact = await adminDb.contact.create({ data: { tenantId: ws.tenantId, phoneE164: '+14165550153' } });
    const parked = await adminDb.lead.create({ data: { tenantId: ws.tenantId, contactId: contact.id, funnelId: ws.funnelId, stageId: ws.stageId, status: 'unreachable' } });
    const second = () => adminDb.lead.create({ data: { tenantId: ws.tenantId, contactId: contact.id, funnelId: ws.funnelId, stageId: ws.stageId } });
    await expect(second()).rejects.toThrow(/leads_one_live_per_contact_funnel_idx|Unique constraint/i);
    await adminDb.lead.update({ where: { id: parked.id }, data: { status: 'bad_number' } });
    await expect(second()).rejects.toThrow(/leads_one_live_per_contact_funnel_idx|Unique constraint/i);
    // The person coming back reopens the same lead.
    await expect(adminDb.lead.update({ where: { id: parked.id }, data: { status: 'open' } })).resolves.toBeTruthy();
  });

  it('is lost only with a reason, and has a reason only when lost', async () => {
    await expect(adminDb.lead.update({ where: { id: ws.leadId }, data: { status: 'unreachable', lostReason: 'unreachable' } })).rejects.toThrow(/leads_lost_needs_reason_check/i);
    await expect(adminDb.lead.update({ where: { id: ws.leadId }, data: { lostReason: 'other' } })).rejects.toThrow(/leads_lost_needs_reason_check/i);
  });

  it('may return once the earlier lead is closed (re-entry)', async () => {
    const contact = await adminDb.contact.create({ data: { tenantId: ws.tenantId, phoneE164: '+14165550151' } });
    const first = await adminDb.lead.create({ data: { tenantId: ws.tenantId, contactId: contact.id, funnelId: ws.funnelId, stageId: ws.stageId } });
    await adminDb.lead.update({ where: { id: first.id }, data: { status: 'lost', lostReason: 'no_budget' } });
    const again = await adminDb.lead.create({ data: { tenantId: ws.tenantId, contactId: contact.id, funnelId: ws.funnelId, stageId: ws.stageId, previousLeadId: first.id } });
    expect(again.previousLeadId).toBe(first.id);
  });

  it('cannot be lost without a reason, nor with one the funnel does not know', async () => {
    await expect(adminDb.lead.update({ where: { id: ws.leadId }, data: { status: 'lost' } })).rejects.toThrow(/leads_lost_needs_reason_check/i);
    await expect(adminDb.lead.update({ where: { id: ws.leadId }, data: { status: 'lost', lostReason: 'because' } })).rejects.toThrow(/leads_lost_reason_check/i);
    // `not_now` is the reason the spec's hand-off rules to re-engagement are keyed on.
    const contact = await adminDb.contact.create({ data: { tenantId: ws.tenantId, phoneE164: '+14165550152' } });
    await expect(adminDb.lead.create({ data: { tenantId: ws.tenantId, contactId: contact.id, funnelId: ws.funnelId, stageId: ws.stageId, status: 'lost', lostReason: 'not_now' } })).resolves.toBeTruthy();
  });

  it('has one contact per phone number in a workspace', async () => {
    await expect(adminDb.contact.create({ data: { tenantId: ws.tenantId, phoneE164: '+14165550150' } })).rejects.toThrow(/Unique constraint/i);
  });

  it('is waiting or ringing once, however many ticks ask', async () => {
    const again = () => adminDb.callQueue.create({ data: { tenantId: ws.tenantId, leadId: ws.leadId, dueAt: new Date(), reason: 'retry', attemptNo: 2 } });
    await expect(again()).rejects.toThrow(/call_queue_one_live_per_lead_idx|Unique constraint/i);
    await adminDb.callQueue.update({ where: { id: ws.callQueueId }, data: { state: 'dialing' } });
    await expect(again()).rejects.toThrow(/call_queue_one_live_per_lead_idx|Unique constraint/i);
    await adminDb.callQueue.update({ where: { id: ws.callQueueId }, data: { state: 'done' } });
    await expect(again()).resolves.toBeTruthy();
  });

  it('has each attempt number once, and each call judged once', async () => {
    await expect(adminDb.dialAttempt.create({ data: { tenantId: ws.tenantId, leadId: ws.leadId, attemptNo: 1 } })).rejects.toThrow(/Unique constraint/i);
    await expect(adminDb.reviewItem.create({ data: { tenantId: ws.tenantId, leadId: ws.leadId, callId: ws.callId, suggestionJson: { decision: 'stay' } } })).rejects.toThrow(/review_items_call_id_key|Unique constraint/i);
  });

  it('is imported once per file row', async () => {
    await expect(adminDb.importRow.create({ data: { tenantId: ws.tenantId, importJobId: ws.importJobId, rowNo: 1, rawJson: {} } })).rejects.toThrow(/Unique constraint/i);
  });

  it('gets a rule-made task once', async () => {
    const make = () => adminDb.leadTask.create({ data: { tenantId: ws.tenantId, leadId: ws.leadId, title: 'Personal call', origin: 'stuck', dedupeKey: `stuck:${ws.leadId}:1` } });
    await expect(make()).resolves.toBeTruthy();
    await expect(make()).rejects.toThrow(/tasks_tenant_id_dedupe_key_key|Unique constraint/i);
  });
});

describe('a funnel', () => {
  it('has one won stage and one lost stage', async () => {
    await expect(adminDb.stage.create({ data: { tenantId: ws.tenantId, funnelId: ws.funnelId, key: 'won2', name: 'Also won', type: 'won', position: 9 } })).rejects.toThrow(/stages_one_won_idx|Unique constraint/i);
    await expect(adminDb.stage.create({ data: { tenantId: ws.tenantId, funnelId: ws.funnelId, key: 'lost2', name: 'Also lost', type: 'lost', position: 9 } })).rejects.toThrow(/stages_one_lost_idx|Unique constraint/i);
  });

  it('keeps a stage that holds a lead or appears in its history', async () => {
    await expect(adminDb.stage.delete({ where: { id: ws.stageId } })).rejects.toThrow(/Foreign key constraint|violates foreign key/i);
  });

  it('lets two stages swap places inside one transaction, and never share one after it', async () => {
    await adminDb.$transaction([
      adminDb.stage.update({ where: { id: ws.stageId }, data: { position: 2 } }),
      adminDb.stage.update({ where: { id: ws.wonStageId }, data: { position: 1 } }),
    ]);
    const positions = await adminDb.stage.findMany({ where: { funnelId: ws.funnelId }, orderBy: { position: 'asc' }, select: { key: true } });
    expect(positions.map((s) => s.key)).toEqual(['won', 'new', 'lost']);
    await expect(adminDb.stage.update({ where: { id: ws.stageId }, data: { position: 1 } })).rejects.toThrow(/stages_funnel_id_position_key|Unique constraint/i);
  });

  it('is the only default of its workspace', async () => {
    await expect(adminDb.funnel.create({ data: { tenantId: ws.tenantId, name: 'Second default', isDefault: true } })).rejects.toThrow(/funnels_one_default_idx|Unique constraint/i);
    await expect(adminDb.funnel.create({ data: { tenantId: ws.tenantId, name: 'Not default' } })).resolves.toBeTruthy();
  });

  it('refuses a threshold outside 0 to 1', async () => {
    await expect(adminDb.funnel.update({ where: { id: ws.funnelId }, data: { autoApplyThreshold: 1.5 } })).rejects.toThrow(/funnels_threshold_check/i);
  });
});

describe('an outbound attempt names what it rings', () => {
  const base = () => ({ tenantId: ws.tenantId, idempotencyKey: randomUUID(), toNumber: '+14165550150', fromNumber: '+14505550100', localDay: new Date('2026-12-04T00:00:00Z'), voicemail: 'hang_up' });

  it('a dial names its lead; a callback names its call', async () => {
    await expect(adminDb.outboundCall.create({ data: { ...base(), source: 'lead', leadId: ws.leadId } })).resolves.toBeTruthy();
    await expect(adminDb.outboundCall.create({ data: { ...base(), source: 'lead' } })).rejects.toThrow(/outbound_calls_source_target_check/i);
    await expect(adminDb.outboundCall.create({ data: base() })).rejects.toThrow(/outbound_calls_source_target_check/i);
    await expect(adminDb.outboundCall.create({ data: { ...base(), source: 'campaign', leadId: ws.leadId } })).rejects.toThrow(/outbound_calls_source_check/i);
  });
});

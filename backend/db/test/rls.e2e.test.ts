import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adminDb,
  appDb,
  asWorkspace,
  createWorkspace,
  ownerDb,
  withNoWorkspace,
  type Workspace,
} from './fixtures.js';

/**
 * Cross-tenant isolation (§17). These are the tests the D1 exit check names, and they
 * assert the database's behaviour, not the API's — the guard in the API is the first
 * lock, this is the second, and the second is the one that still holds when a service
 * forgets a `where: { tenantId }`.
 */

let acme: Workspace;
let globex: Workspace;

beforeAll(async () => {
  acme = await createWorkspace('acme');
  globex = await createWorkspace('globex');
});

afterAll(async () => {
  await Promise.all([ownerDb.$disconnect(), appDb.$disconnect(), adminDb.$disconnect()]);
});

describe('the app connection is actually RLS-enforced', () => {
  it('connects as a portal_app member that neither owns the tables nor bypasses RLS', async () => {
    const [probe] = await appDb.$queryRaw<
      { bypasses: boolean; superuser: boolean; member: boolean; owns: boolean }[]
    >`
      SELECT
        (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypasses,
        (SELECT rolsuper     FROM pg_roles WHERE rolname = current_user) AS superuser,
        pg_has_role(current_user, 'portal_app', 'member')                AS member,
        pg_get_userbyid(relowner) = current_user                         AS owns
      FROM pg_class WHERE oid = 'public.tenants'::regclass
    `;
    expect(probe).toMatchObject({
      bypasses: false,
      superuser: false,
      member: true,
      owns: false,
    });
  });
});

describe('reads are confined to the workspace in context', () => {
  it('sees its own rows and none of the neighbour’s', async () => {
    const rows = await asWorkspace(acme.tenantId, (db) =>
      db.agent.findMany({ select: { id: true } }),
    );
    const ids = rows.map((r) => r.id);
    expect(ids).toContain(acme.agentId);
    expect(ids).not.toContain(globex.agentId);
  });

  it('cannot reach another workspace’s row even by primary key', async () => {
    const agent = await asWorkspace(acme.tenantId, (db) =>
      db.agent.findUnique({ where: { id: globex.agentId } }),
    );
    expect(agent).toBeNull();
  });

  it('cannot reach another workspace’s calls, ledger or audit log', async () => {
    const found = await asWorkspace(acme.tenantId, async (db) => ({
      call: await db.call.findUnique({ where: { id: globex.callId } }),
      tenant: await db.tenant.findUnique({ where: { id: globex.tenantId } }),
      ledger: await db.creditLedger.count({ where: { tenantId: globex.tenantId } }),
    }));
    expect(found.call).toBeNull();
    expect(found.tenant).toBeNull();
    expect(found.ledger).toBe(0);
  });

  it('hides agent_versions through the parent agent, not a column of its own', async () => {
    const versions = await asWorkspace(acme.tenantId, (db) =>
      db.agentVersion.findMany({ where: { agentId: globex.agentId } }),
    );
    expect(versions).toHaveLength(0);
  });

  it('hides users who have no membership in the workspace', async () => {
    const users = await asWorkspace(acme.tenantId, (db) =>
      db.user.findMany({ select: { id: true } }),
    );
    const ids = users.map((u) => u.id);
    expect(ids).toContain(acme.userId);
    expect(ids).not.toContain(globex.userId);
  });

  it('lets a member read a co-member, which is what GET /members needs', async () => {
    const alsoInA = await ownerDb.user.create({
      data: {
        authProviderId: `auth0|second-${acme.tenantId}`,
        email: `second-${acme.tenantId}@example.test`,
      },
    });
    await ownerDb.membership.create({
      data: { tenantId: acme.tenantId, userId: alsoInA.id, role: 'editor' },
    });

    const ids = (
      await asWorkspace(acme.tenantId, (db) => db.user.findMany({ select: { id: true } }))
    ).map((u) => u.id);
    expect(ids).toEqual(expect.arrayContaining([acme.userId, alsoInA.id]));
  });

  it('sees nothing at all when no workspace is set — the default is deny', async () => {
    const counts = await withNoWorkspace(async (db) => ({
      tenants: await db.tenant.count(),
      agents: await db.agent.count(),
      calls: await db.call.count(),
      users: await db.user.count(),
    }));
    expect(counts).toEqual({ tenants: 0, agents: 0, calls: 0, users: 0 });
  });

  it('does not leak context between transactions on a pooled connection', async () => {
    await asWorkspace(acme.tenantId, (db) => db.agent.count());
    const leaked = await withNoWorkspace((db) => db.agent.count());
    expect(leaked).toBe(0);
  });
});

/**
 * D6/D7 resources: every tenant-scoped table the later days added, checked the same three
 * ways — own row visible, neighbour's row invisible even by primary key, neighbour's row
 * not insertable. The list is the §15 data model minus the tables above, so a table added
 * without an RLS policy fails here rather than in production.
 */
describe('D6/D7 tenant-scoped resources are isolated the same way', () => {
  type Row = { id: string };
  const resources: Array<{ table: string; own: (w: Workspace) => string; find: (db: Parameters<Parameters<typeof asWorkspace>[1]>[0], id: string) => Promise<Row | null>; count: (db: Parameters<Parameters<typeof asWorkspace>[1]>[0], tenantId: string) => Promise<number> }> = [
    { table: 'knowledge_sources', own: (w) => w.knowledgeSourceId, find: (db, id) => db.knowledgeSource.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.knowledgeSource.count({ where: { tenantId: t } }) },
    { table: 'phone_plans', own: (w) => w.phonePlanId, find: (db, id) => db.phonePlan.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.phonePlan.count({ where: { tenantId: t } }) },
    { table: 'phone_numbers', own: (w) => w.phoneNumberId, find: (db, id) => db.phoneNumber.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.phoneNumber.count({ where: { tenantId: t } }) },
    { table: 'credit_lots', own: (w) => w.creditLotId, find: (db, id) => db.creditLot.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.creditLot.count({ where: { tenantId: t } }) },
    { table: 'purchases', own: (w) => w.purchaseId, find: (db, id) => db.purchase.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.purchase.count({ where: { tenantId: t } }) },
    { table: 'invoices', own: (w) => w.invoiceId, find: (db, id) => db.invoice.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.invoice.count({ where: { tenantId: t } }) },
    { table: 'alerts', own: (w) => w.alertId, find: (db, id) => db.alert.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.alert.count({ where: { tenantId: t } }) },
    { table: 'notifications', own: (w) => w.notificationId, find: (db, id) => db.notification.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.notification.count({ where: { tenantId: t } }) },
    { table: 'outbound_calls', own: (w) => w.outboundCallId, find: (db, id) => db.outboundCall.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.outboundCall.count({ where: { tenantId: t } }) },
    { table: 'dnc_entries', own: (w) => w.dncEntryId, find: (db, id) => db.dncEntry.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.dncEntry.count({ where: { tenantId: t } }) },
    { table: 'workspace_automations', own: (w) => w.workspaceAutomationId, find: (db, id) => db.workspaceAutomation.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.workspaceAutomation.count({ where: { tenantId: t } }) },
    { table: 'integration_links', own: (w) => w.integrationLinkId, find: (db, id) => db.integrationLink.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.integrationLink.count({ where: { tenantId: t } }) },
    { table: 'integration_deliveries', own: (w) => w.integrationDeliveryId, find: (db, id) => db.integrationDelivery.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.integrationDelivery.count({ where: { tenantId: t } }) },
    { table: 'integration_imports', own: (w) => w.integrationImportId, find: (db, id) => db.integrationImport.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.integrationImport.count({ where: { tenantId: t } }) },
    { table: 'integration_connections', own: (w) => w.integrationConnectionId, find: (db, id) => db.integrationConnection.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.integrationConnection.count({ where: { tenantId: t } }) },
    { table: 'calendar_connections', own: (w) => w.calendarConnectionId, find: (db, id) => db.calendarConnection.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.calendarConnection.count({ where: { tenantId: t } }) },
    // ADR 0052: the settings row is keyed by the workspace itself.
    { table: 'booking_settings', own: (w) => w.tenantId, find: async (db, id) => ((await db.bookingSetting.findUnique({ where: { tenantId: id }, select: { tenantId: true } })) ? { id } : null), count: (db, t) => db.bookingSetting.count({ where: { tenantId: t } }) },
    { table: 'bookings', own: (w) => w.bookingId, find: (db, id) => db.booking.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.booking.count({ where: { tenantId: t } }) },
    // ADR 0053: every Leads table carries tenant_id and the same two policies.
    { table: 'funnels', own: (w) => w.funnelId, find: (db, id) => db.funnel.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.funnel.count({ where: { tenantId: t } }) },
    { table: 'stages', own: (w) => w.stageId, find: (db, id) => db.stage.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.stage.count({ where: { tenantId: t } }) },
    { table: 'contacts', own: (w) => w.contactId, find: (db, id) => db.contact.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.contact.count({ where: { tenantId: t } }) },
    { table: 'lead_lists', own: (w) => w.leadListId, find: (db, id) => db.leadList.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.leadList.count({ where: { tenantId: t } }) },
    { table: 'leads', own: (w) => w.leadId, find: (db, id) => db.lead.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.lead.count({ where: { tenantId: t } }) },
    { table: 'intake_channels', own: (w) => w.intakeChannelId, find: (db, id) => db.intakeChannel.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.intakeChannel.count({ where: { tenantId: t } }) },
    { table: 'import_jobs', own: (w) => w.importJobId, find: (db, id) => db.importJob.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.importJob.count({ where: { tenantId: t } }) },
    { table: 'import_rows', own: (w) => w.importRowId, find: (db, id) => db.importRow.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.importRow.count({ where: { tenantId: t } }) },
    { table: 'call_queue', own: (w) => w.callQueueId, find: (db, id) => db.callQueue.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.callQueue.count({ where: { tenantId: t } }) },
    { table: 'dial_attempts', own: (w) => w.dialAttemptId, find: (db, id) => db.dialAttempt.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.dialAttempt.count({ where: { tenantId: t } }) },
    { table: 'stage_history', own: (w) => w.stageHistoryId, find: (db, id) => db.stageHistory.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.stageHistory.count({ where: { tenantId: t } }) },
    { table: 'lead_activities', own: (w) => w.leadActivityId, find: (db, id) => db.leadActivity.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.leadActivity.count({ where: { tenantId: t } }) },
    { table: 'consent_records', own: (w) => w.consentRecordId, find: (db, id) => db.consentRecord.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.consentRecord.count({ where: { tenantId: t } }) },
    { table: 'review_items', own: (w) => w.reviewItemId, find: (db, id) => db.reviewItem.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.reviewItem.count({ where: { tenantId: t } }) },
    { table: 'tasks', own: (w) => w.leadTaskId, find: (db, id) => db.leadTask.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.leadTask.count({ where: { tenantId: t } }) },
    { table: 'playbooks', own: (w) => w.playbookId, find: (db, id) => db.playbook.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.playbook.count({ where: { tenantId: t } }) },
    { table: 'jobs', own: (w) => w.jobId, find: (db, id) => db.job.findUnique({ where: { id }, select: { id: true } }), count: (db, t) => db.job.count({ where: { tenantId: t } }) },
  ];

  it.each(resources.map((r) => [r.table, r] as const))('%s: own row visible, neighbour’s invisible by id and by tenant filter', async (_table, r) => {
    const own = await asWorkspace(acme.tenantId, (db) => r.find(db, r.own(acme)));
    expect(own?.id).toBe(r.own(acme));
    const theirs = await asWorkspace(acme.tenantId, (db) => r.find(db, r.own(globex)));
    expect(theirs).toBeNull();
    expect(await asWorkspace(acme.tenantId, (db) => r.count(db, globex.tenantId))).toBe(0);
    expect(await asWorkspace(globex.tenantId, (db) => r.count(db, globex.tenantId))).toBeGreaterThanOrEqual(1);
    expect(await withNoWorkspace((db) => r.count(db, globex.tenantId))).toBe(0);
  });

  it('refuses to plant a phone number, an alert or a job in another workspace', async () => {
    await expect(
      asWorkspace(acme.tenantId, (db) =>
        db.phoneNumber.create({ data: { tenantId: globex.tenantId, e164: '+14505559999', type: 'retell_twilio', inboundToken: `tok_${globex.tenantId}` } }),
      ),
    ).rejects.toThrow(/row-level security/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.alert.create({ data: { tenantId: globex.tenantId, type: 'planted' } }))).rejects.toThrow(/row-level security/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.job.create({ data: { tenantId: globex.tenantId, type: 'planted' } }))).rejects.toThrow(/row-level security/i);
    // D18: neither a do-not-call entry nor an outbound attempt counted against a neighbour's cap.
    await expect(asWorkspace(acme.tenantId, (db) => db.dncEntry.create({ data: { tenantId: globex.tenantId, e164: '+14165550999', source: 'manual' } }))).rejects.toThrow(/row-level security/i);
    // ADR 0052: nor a booking that would hold a neighbour's time, nor its booking hours.
    await expect(
      asWorkspace(acme.tenantId, (db) => db.booking.create({ data: { tenantId: globex.tenantId, calendarId: 'x', startsAt: new Date('2027-02-01T14:00:00Z'), endsAt: new Date('2027-02-01T14:30:00Z'), timezone: 'UTC', callerName: 'planted' } })),
    ).rejects.toThrow(/row-level security/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.bookingSetting.update({ where: { tenantId: globex.tenantId }, data: { appointmentMinutes: 5 } }))).rejects.toThrow();
    // ADR 0051: a calendar grant cannot be planted on a neighbour.
    await expect(asWorkspace(acme.tenantId, (db) => db.calendarConnection.create({ data: { tenantId: globex.tenantId, refreshTokenJson: { sealed: true } } }))).rejects.toThrow(/row-level security/i);
    await expect(
      asWorkspace(acme.tenantId, (db) =>
        db.outboundCall.create({ data: { tenantId: globex.tenantId, idempotencyKey: randomUUID(), sourceCallId: 'x', toNumber: '+1', fromNumber: '+1', localDay: new Date(), voicemail: 'off' } }),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('refuses to plant a lead, a queue entry or a stage move in another workspace', async () => {
    const planted = { tenantId: globex.tenantId };
    await expect(asWorkspace(acme.tenantId, (db) => db.funnel.create({ data: { ...planted, name: 'planted' } }))).rejects.toThrow(/row-level security/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.contact.create({ data: { ...planted, phoneE164: '+14165550999' } }))).rejects.toThrow(/row-level security/i);
    await expect(
      asWorkspace(acme.tenantId, (db) => db.lead.create({ data: { ...planted, contactId: globex.contactId, funnelId: globex.funnelId, stageId: globex.wonStageId, status: 'won' } })),
    ).rejects.toThrow(/row-level security/i);
    // A queue entry is a call someone else would pay for.
    await expect(asWorkspace(acme.tenantId, (db) => db.callQueue.create({ data: { ...planted, leadId: globex.leadId, dueAt: new Date(), state: 'done' } }))).rejects.toThrow(/row-level security/i);
    await expect(
      asWorkspace(acme.tenantId, (db) => db.stageHistory.create({ data: { ...planted, leadId: globex.leadId, funnelId: globex.funnelId, toStageId: globex.wonStageId, decision: 'manual', actorType: 'user' } })),
    ).rejects.toThrow(/row-level security/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.consentRecord.create({ data: { ...planted, contactId: globex.contactId, source: 'written' } }))).rejects.toThrow(/row-level security/i);
    // Nor can a neighbour's lead be moved, paused or deleted by id.
    expect((await asWorkspace(acme.tenantId, (db) => db.lead.updateMany({ where: { id: globex.leadId }, data: { stageId: globex.wonStageId } }))).count).toBe(0);
    expect((await asWorkspace(acme.tenantId, (db) => db.callQueue.updateMany({ where: { id: globex.callQueueId }, data: { state: 'cancelled' } }))).count).toBe(0);
    expect((await asWorkspace(acme.tenantId, (db) => db.stage.deleteMany({ where: { id: globex.wonStageId } }))).count).toBe(0);
  });

  it('lets every workspace read the funnel template catalogue and none of them write it', async () => {
    await ownerDb.funnelTemplate.upsert({ where: { id: 'rls_probe' }, create: { id: 'rls_probe', name: 'Probe', funnelType: 'inbound', stagesJson: [] }, update: {} });
    expect(await asWorkspace(acme.tenantId, (db) => db.funnelTemplate.count({ where: { id: 'rls_probe' } }))).toBe(1);
    await expect(asWorkspace(acme.tenantId, (db) => db.funnelTemplate.update({ where: { id: 'rls_probe' }, data: { name: 'Rewritten' } }))).rejects.toThrow(/permission denied/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.funnelTemplate.create({ data: { id: `planted_${acme.tenantId}`, name: 'x', funnelType: 'inbound', stagesJson: [] } }))).rejects.toThrow(/permission denied/i);
  });

  it('lets every workspace read the automation catalogue and none of them write it', async () => {
    expect(await asWorkspace(acme.tenantId, (db) => db.integrationAutomation.count({ where: { id: 'fixture_automation' } }))).toBe(1);
    await expect(asWorkspace(acme.tenantId, (db) => db.integrationAutomation.update({ where: { id: 'fixture_automation' }, data: { active: true } }))).rejects.toThrow(/permission denied/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.integrationAutomation.create({ data: { id: 'planted_automation', name: 'x', description: 'x', event: 'lead.created', appName: 'x' } }))).rejects.toThrow(/permission denied/i);
  });

  it('cannot dismiss, release or re-route a neighbour’s rows by id', async () => {
    expect((await asWorkspace(acme.tenantId, (db) => db.alert.updateMany({ where: { id: globex.alertId }, data: { dismissedAt: new Date() } }))).count).toBe(0);
    expect((await asWorkspace(acme.tenantId, (db) => db.phoneNumber.updateMany({ where: { id: globex.phoneNumberId }, data: { status: 'released' } }))).count).toBe(0);
    expect((await asWorkspace(acme.tenantId, (db) => db.knowledgeSource.deleteMany({ where: { id: globex.knowledgeSourceId } }))).count).toBe(0);
    const survivor = await ownerDb.phoneNumber.findUniqueOrThrow({ where: { id: globex.phoneNumberId } });
    expect(survivor.status).toBe('active');
  });

  it('keeps the ledger, notifications and reconciliation runs read-only or unreachable for the app role', async () => {
    // notifications: the portal may read its own, never write.
    await expect(asWorkspace(acme.tenantId, (db) => db.notification.create({ data: { tenantId: acme.tenantId, kind: 'x', dedupeKey: `x:${acme.tenantId}`, channel: 'email' } }))).rejects.toThrow(/permission denied/i);
    // reconciliation_runs: global, staff-only.
    await expect(withNoWorkspace((db) => db.$queryRawUnsafe('SELECT 1 FROM "reconciliation_runs" LIMIT 1'))).rejects.toThrow(/permission denied/i);
    // platform_settings (admin §9): global, staff-only.
    await expect(withNoWorkspace((db) => db.$queryRawUnsafe('SELECT 1 FROM "platform_settings" LIMIT 1'))).rejects.toThrow(/permission denied/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.$executeRawUnsafe(`INSERT INTO "platform_settings" (key, value) VALUES ('concurrency_alert_pct', '1')`))).rejects.toThrow(/permission denied/i);
    // exchange_rates (ADR 0049): global, staff-only. A customer connection can neither read a rate nor plant one.
    await expect(withNoWorkspace((db) => db.$queryRawUnsafe('SELECT 1 FROM "exchange_rates" LIMIT 1'))).rejects.toThrow(/permission denied/i);
    await expect(asWorkspace(acme.tenantId, (db) => db.$queryRawUnsafe('SELECT 1 FROM "exchange_rates" LIMIT 1'))).rejects.toThrow(/permission denied/i);
    await expect(
      asWorkspace(acme.tenantId, (db) =>
        db.$executeRawUnsafe(`INSERT INTO "exchange_rates" (base_currency, quote_currency, rate, observed_on, source, series) VALUES ('USD', 'CAD', 0.01, '2026-11-17', 'planted', 'FXUSDCAD')`),
      ),
    ).rejects.toThrow(/permission denied/i);
  });
});

describe('writes are confined to the workspace in context', () => {
  it('refuses to insert a row belonging to another workspace', async () => {
    await expect(
      asWorkspace(acme.tenantId, (db) =>
        db.agent.create({ data: { tenantId: globex.tenantId, name: 'planted' } }),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('silently updates nothing when the target is another workspace', async () => {
    await asWorkspace(acme.tenantId, (db) =>
      db.agent.updateMany({ where: { id: globex.agentId }, data: { name: 'renamed' } }),
    );
    const survivor = await ownerDb.agent.findUniqueOrThrow({ where: { id: globex.agentId } });
    expect(survivor.name).not.toBe('renamed');
  });

  it('silently deletes nothing when the target is another workspace', async () => {
    const removed = await asWorkspace(acme.tenantId, (db) =>
      db.agent.deleteMany({ where: { id: globex.agentId } }),
    );
    expect(removed.count).toBe(0);
    await expect(
      ownerDb.agent.findUniqueOrThrow({ where: { id: globex.agentId } }),
    ).resolves.toBeTruthy();
  });
});

describe('a profile belongs to its owner, not to the workspace', () => {
  it('lets a user edit their own row', async () => {
    await asWorkspace(
      acme.tenantId,
      (db) => db.user.update({ where: { id: acme.userId }, data: { name: 'Renamed by self' } }),
      acme.userId,
    );
    const updated = await ownerDb.user.findUniqueOrThrow({ where: { id: acme.userId } });
    expect(updated.name).toBe('Renamed by self');
  });

  it('refuses to let one member rewrite a co-member’s profile', async () => {
    const coMember = await ownerDb.user.create({
      data: {
        authProviderId: `auth0|colleague-${acme.tenantId}`,
        email: `colleague-${acme.tenantId}@example.test`,
        name: 'Colleague',
      },
    });
    await ownerDb.membership.create({
      data: { tenantId: acme.tenantId, userId: coMember.id, role: 'editor' },
    });

    // Visible — they share a workspace — but not writable.
    const visible = await asWorkspace(
      acme.tenantId,
      (db) => db.user.findUnique({ where: { id: coMember.id } }),
      acme.userId,
    );
    expect(visible).not.toBeNull();

    const changed = await asWorkspace(
      acme.tenantId,
      (db) => db.user.updateMany({ where: { id: coMember.id }, data: { name: 'Hijacked' } }),
      acme.userId,
    );
    expect(changed.count).toBe(0);

    const survivor = await ownerDb.user.findUniqueOrThrow({ where: { id: coMember.id } });
    expect(survivor.name).toBe('Colleague');
  });

  it('refuses every profile write when no user is in context', async () => {
    const changed = await asWorkspace(acme.tenantId, (db) =>
      db.user.updateMany({ where: { id: acme.userId }, data: { name: 'No context' } }),
    );
    expect(changed.count).toBe(0);
  });
});

describe('staff-only tables are out of reach entirely', () => {
  it.each(['staff_users', 'staff_audit_log', 'customer_notes', 'tenant_overrides', 'refunds'])(
    'denies portal_app any access to %s',
    async (table) => {
      await expect(
        withNoWorkspace((db) => db.$queryRawUnsafe(`SELECT 1 FROM "${table}" LIMIT 1`)),
      ).rejects.toThrow(/permission denied/i);
    },
  );

  it('hides internal ticket notes from the customer connection', async () => {
    const ticket = await ownerDb.supportTicket.create({
      data: { tenantId: acme.tenantId, subject: 'Call quality' },
    });
    await ownerDb.ticketMessage.createMany({
      data: [
        { ticketId: ticket.id, authorType: 'customer', body: 'visible to the customer' },
        { ticketId: ticket.id, authorType: 'staff', body: 'staff eyes only', isInternal: true },
      ],
    });

    const visible = await asWorkspace(acme.tenantId, (db) =>
      db.ticketMessage.findMany({ where: { ticketId: ticket.id } }),
    );
    expect(visible.map((m) => m.body)).toEqual(['visible to the customer']);
  });
});

describe('the admin connection crosses workspaces on purpose', () => {
  it('reads both workspaces without setting any context', async () => {
    const ids = (await adminDb.agent.findMany({ select: { id: true } })).map((a) => a.id);
    expect(ids).toEqual(expect.arrayContaining([acme.agentId, globex.agentId]));
  });

  it('reads the staff tables the app connection cannot', async () => {
    await expect(adminDb.staffRoleLimit.count()).resolves.toBeGreaterThanOrEqual(0);
  });
});

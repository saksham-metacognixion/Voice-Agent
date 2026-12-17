import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

/**
 * Every test run gets its own workspaces, so runs do not interfere and nothing has to
 * be torn down — which matters here, because credit_ledger rows cannot be deleted and
 * a tenant that has any is therefore undeletable (that is the point of §17).
 */
export const ownerDb = new PrismaClient({
  datasources: { db: { url: requireEnv('DIRECT_DATABASE_URL') } },
});

/** The runtime connection: a portal_app member, RLS applies. */
export const appDb = new PrismaClient({
  datasources: { db: { url: requireEnv('DATABASE_URL') } },
});

/** The privileged connection: a portal_admin member, crosses workspaces. */
export const adminDb = new PrismaClient({
  datasources: { db: { url: requireEnv('ADMIN_DATABASE_URL') } },
});

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. Run these through "pnpm --filter @portal/db test:e2e", ` +
        'which loads the root .env.',
    );
  }
  return value;
}

export interface Workspace {
  tenantId: string;
  userId: string;
  agentId: string;
  callId: string;
  /** D6/D7 tenant-scoped rows, one of each, for the isolation matrix. */
  knowledgeSourceId: string;
  phonePlanId: string;
  phoneNumberId: string;
  creditLotId: string;
  purchaseId: string;
  invoiceId: string;
  alertId: string;
  notificationId: string;
  jobId: string;
  outboundCallId: string;
  dncEntryId: string;
  calendarConnectionId: string;
  integrationConnectionId: string;
  integrationLinkId: string;
  integrationDeliveryId: string;
  integrationImportId: string;
  workspaceAutomationId: string;
  bookingId: string;
  /** ADR 0053: one row in every Leads table. */
  funnelId: string;
  stageId: string;
  wonStageId: string;
  contactId: string;
  leadListId: string;
  leadId: string;
  intakeChannelId: string;
  importJobId: string;
  importRowId: string;
  callQueueId: string;
  dialAttemptId: string;
  stageHistoryId: string;
  leadActivityId: string;
  consentRecordId: string;
  reviewItemId: string;
  leadTaskId: string;
  playbookId: string;
}

/** Builds one fully populated workspace on the owner connection, bypassing RLS. */
export async function createWorkspace(label: string): Promise<Workspace> {
  const suffix = randomUUID().slice(0, 8);

  const tenant = await ownerDb.tenant.create({
    data: { name: `${label} ${suffix}`, country: 'CA' },
  });
  const user = await ownerDb.user.create({
    data: {
      authProviderId: `auth0|${label}-${suffix}`,
      email: `${label}-${suffix}@example.test`,
      name: `${label} owner`,
    },
  });
  await ownerDb.membership.create({
    data: { tenantId: tenant.id, userId: user.id, role: 'owner' },
  });
  const agent = await ownerDb.agent.create({
    data: { tenantId: tenant.id, name: `${label} receptionist` },
  });
  await ownerDb.agentVersion.create({
    data: { agentId: agent.id, versionNo: 1, source: 'generated', briefJson: { label } },
  });
  const call = await ownerDb.call.create({
    data: {
      id: `call_${label}_${suffix}`,
      tenantId: tenant.id,
      agentId: agent.id,
      channel: 'phone',
      status: 'ended',
      durationS: 120,
      rate: 1.0,
      creditsCharged: 2.0,
    },
  });
  await ownerDb.creditLedger.create({
    data: { tenantId: tenant.id, delta: 20, balanceAfter: 20, reason: 'trial' },
  });

  // D6/D7: one row in every tenant-scoped table the later days added.
  const knowledge = await ownerDb.knowledgeSource.create({
    data: { tenantId: tenant.id, agentId: agent.id, type: 'text', name: `${label} faq`, status: 'ready' },
  });
  const plan = await ownerDb.phonePlan.create({
    data: { tenantId: tenant.id, agentId: agent.id, option: 'new', country: 'CA', status: 'executed' },
  });
  const number = await ownerDb.phoneNumber.create({
    data: {
      tenantId: tenant.id,
      agentId: agent.id,
      planId: plan.id,
      e164: `+1450${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`,
      type: 'retell_twilio',
      status: 'active',
      inboundToken: `tok_${randomUUID().replace(/-/g, '')}`,
      country: 'CA',
      nextRentalAt: new Date(Date.now() + 86_400_000),
    },
  });
  const purchase = await ownerDb.purchase.create({
    data: { tenantId: tenant.id, packId: 'starter', amountCents: 4_900, currency: 'USD', credits: 150, status: 'paid', stripeSessionId: `cs_${suffix}_${label}` },
  });
  const lot = await ownerDb.creditLot.create({
    data: { tenantId: tenant.id, purchaseId: purchase.id, creditsTotal: 150, creditsRemaining: 150, expiresAt: new Date(Date.now() + 365 * 86_400_000) },
  });
  const invoice = await ownerDb.invoice.create({
    data: { tenantId: tenant.id, purchaseId: purchase.id, stripeInvoiceId: `in_${suffix}_${label}`, stripeCustomerId: `cus_${suffix}_${label}`, amountCents: 4_900, currency: 'USD', status: 'paid' },
  });
  const alert = await ownerDb.alert.create({
    data: { tenantId: tenant.id, type: 'low_balance', key: 'low_balance:20', threshold: 20, channel: 'in_app' },
  });
  const notification = await ownerDb.notification.create({
    data: { tenantId: tenant.id, userId: user.id, kind: 'low_balance', dedupeKey: `rls:${suffix}:${label}`, channel: 'email', status: 'sent' },
  });
  const job = await ownerDb.job.create({ data: { tenantId: tenant.id, type: 'generate-agent', status: 'succeeded' } });
  const outbound = await ownerDb.outboundCall.create({
    data: { tenantId: tenant.id, idempotencyKey: randomUUID(), sourceCallId: call.id, toNumber: '+14165550123', fromNumber: '+14505550100', localDay: new Date('2026-10-28T00:00:00Z'), voicemail: 'hang_up' },
  });
  const dnc = await ownerDb.dncEntry.create({ data: { tenantId: tenant.id, e164: '+14165550123', source: 'manual' } });
  await ownerDb.integrationAutomation.createMany({ data: [{ id: 'fixture_automation', name: 'Fixture', description: 'Fixture.', event: 'lead.created', appName: 'Fixture', active: false }], skipDuplicates: true });
  const automation = await ownerDb.workspaceAutomation.create({ data: { tenantId: tenant.id, automationId: 'fixture_automation' } });
  const calendar = await ownerDb.calendarConnection.create({ data: { tenantId: tenant.id, accountEmail: 'owner@example.test', refreshTokenJson: { sealed: true } } });
  const integration = await ownerDb.integrationConnection.create({ data: { tenantId: tenant.id, provider: 'hubspot', accountId: '1', refreshTokenJson: { sealed: true } } });
  await ownerDb.bookingSetting.create({ data: { tenantId: tenant.id, appointmentMinutes: 30, hoursJson: { days: { mon: [{ open: '09:00', close: '17:00' }] }, closed_dates: [] } } });
  const booking = await ownerDb.booking.create({
    data: { tenantId: tenant.id, calendarId: 'owner@example.test', status: 'confirmed', startsAt: new Date('2027-01-04T14:00:00Z'), endsAt: new Date('2027-01-04T14:30:00Z'), timezone: 'America/Toronto', callerName: 'Dana Lee' },
  });

  // ADR 0053: a funnel with three stages, one lead on a list, and one row of everything
  // that hangs off a lead.
  const funnel = await ownerDb.funnel.create({ data: { tenantId: tenant.id, name: `${label} funnel`, isDefault: true } });
  const [stage, wonStage] = await Promise.all([
    ownerDb.stage.create({ data: { tenantId: tenant.id, funnelId: funnel.id, key: 'new', name: 'New', position: 1 } }),
    ownerDb.stage.create({ data: { tenantId: tenant.id, funnelId: funnel.id, key: 'won', name: 'Won', type: 'won', position: 2 } }),
    ownerDb.stage.create({ data: { tenantId: tenant.id, funnelId: funnel.id, key: 'lost', name: 'Lost', type: 'lost', position: 3 } }),
  ]);
  const contact = await ownerDb.contact.create({ data: { tenantId: tenant.id, phoneE164: '+14165550150', firstName: 'Maria' } });
  const list = await ownerDb.leadList.create({ data: { tenantId: tenant.id, name: `${label} list`, funnelId: funnel.id } });
  const lead = await ownerDb.lead.create({
    data: { tenantId: tenant.id, contactId: contact.id, funnelId: funnel.id, stageId: stage.id, listId: list.id, position: 1, consentSource: 'web_form' },
  });
  const channel = await ownerDb.intakeChannel.create({ data: { tenantId: tenant.id, listId: list.id, type: 'email' } });
  const importJob = await ownerDb.importJob.create({ data: { tenantId: tenant.id, listId: list.id, fileName: 'leads.csv', status: 'done' } });
  const importRow = await ownerDb.importRow.create({ data: { tenantId: tenant.id, importJobId: importJob.id, rowNo: 1, rawJson: { phone: '416 555 0150' }, leadId: lead.id } });
  const queued = await ownerDb.callQueue.create({ data: { tenantId: tenant.id, listId: list.id, leadId: lead.id, dueAt: new Date(), position: 1 } });
  const attempt = await ownerDb.dialAttempt.create({ data: { tenantId: tenant.id, leadId: lead.id, listId: list.id, attemptNo: 1, outcome: 'no_answer' } });
  const history = await ownerDb.stageHistory.create({
    data: { tenantId: tenant.id, leadId: lead.id, funnelId: funnel.id, toStageId: stage.id, decision: 'entry', actorType: 'system', evidenceJson: ['imported'], reason: 'Imported' },
  });
  // ADR 0055: the lead's record in the connected app, and one event owed to it.
  const integrationLink = await ownerDb.integrationLink.create({ data: { tenantId: tenant.id, provider: 'hubspot', leadId: lead.id, externalId: '501' } });
  const integrationDelivery = await ownerDb.integrationDelivery.create({
    data: { tenantId: tenant.id, provider: 'hubspot', automationId: 'fixture_automation', event: 'lead.created', leadId: lead.id, stageHistoryId: history.id, dedupeKey: `fixture:${lead.id}` },
  });
  // ADR 0055 inbound: one finished run that brought a list's contacts in.
  const integrationImport = await ownerDb.integrationImport.create({
    data: { tenantId: tenant.id, provider: 'hubspot', externalListId: '701', funnelId: funnel.id, status: 'done', finishedAt: new Date() },
  });
  const activity = await ownerDb.leadActivity.create({ data: { tenantId: tenant.id, leadId: lead.id, type: 'import', actorType: 'system', payloadJson: { row: 1 } } });
  const consent = await ownerDb.consentRecord.create({ data: { tenantId: tenant.id, contactId: contact.id, leadId: lead.id, source: 'web_form', importJobId: importJob.id } });
  const review = await ownerDb.reviewItem.create({ data: { tenantId: tenant.id, leadId: lead.id, callId: call.id, suggestionJson: { decision: 'advance' } } });
  const task = await ownerDb.leadTask.create({ data: { tenantId: tenant.id, leadId: lead.id, title: 'Send pricing' } });
  const playbook = await ownerDb.playbook.create({ data: { tenantId: tenant.id, funnelType: 'inbound', rulesJson: { max_attempts: 4 } } });

  return {
    funnelId: funnel.id,
    stageId: stage.id,
    wonStageId: wonStage.id,
    contactId: contact.id,
    leadListId: list.id,
    leadId: lead.id,
    intakeChannelId: channel.id,
    importJobId: importJob.id,
    importRowId: importRow.id,
    callQueueId: queued.id,
    dialAttemptId: attempt.id,
    stageHistoryId: history.id,
    leadActivityId: activity.id,
    consentRecordId: consent.id,
    reviewItemId: review.id,
    leadTaskId: task.id,
    playbookId: playbook.id,
    tenantId: tenant.id,
    userId: user.id,
    agentId: agent.id,
    callId: call.id,
    knowledgeSourceId: knowledge.id,
    phonePlanId: plan.id,
    phoneNumberId: number.id,
    creditLotId: lot.id,
    purchaseId: purchase.id,
    invoiceId: invoice.id,
    alertId: alert.id,
    notificationId: notification.id,
    jobId: job.id,
    outboundCallId: outbound.id,
    dncEntryId: dnc.id,
    calendarConnectionId: calendar.id,
    integrationConnectionId: integration.id,
    integrationLinkId: integrationLink.id,
    integrationDeliveryId: integrationDelivery.id,
    integrationImportId: integrationImport.id,
    workspaceAutomationId: automation.id,
    bookingId: booking.id,
  };
}

/**
 * Runs `fn` with the same GUCs withWorkspace() sets at runtime. Pass `userId` for the
 * policies where "my workspace" is not a tight enough answer — see users_update_self.
 */
export async function asWorkspace<T>(
  tenantId: string,
  fn: (tx: PrismaClient) => Promise<T>,
  userId?: string,
): Promise<T> {
  return appDb.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    if (userId) {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${userId}, true)`;
    }
    return fn(tx as unknown as PrismaClient);
  });
}

/** Runs `fn` on the app connection with no workspace in context. */
export async function withNoWorkspace<T>(fn: (tx: PrismaClient) => Promise<T>): Promise<T> {
  return appDb.$transaction(async (tx) => fn(tx as unknown as PrismaClient));
}

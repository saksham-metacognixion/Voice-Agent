import { adminDb } from '@portal/db';
import type { LeadEventFacts, LeadPerson } from './hubspot-contact';

/** One `integration_deliveries` row, as the sending needs it. */
export interface DeliveryRow {
  id: string;
  tenantId: string;
  automationId: string;
  event: string;
  leadId: string;
  stageHistoryId: string | null;
  reason: string | null;
  attempts: number;
  nextAttemptAt: Date;
  createdAt: Date;
}

export type Settled = { status: 'sent'; externalId: string } | { status: 'skipped' | 'ambiguous' | 'failed'; reason: string };

/** What a sender's own error means for a row. `rejected` = the app refused this write for good; `unavailable` = try again later. */
export type SendFailure = { kind: 'rejected'; status: number } | { kind: 'unavailable'; retryAfterMs: number | null };

/**
 * One app the outbox is sent to (ADR 0055 §7). `IntegrationDeliveryService` owns the rows,
 * their order, the retries and what a refusal means; a sender owns what one event looks like
 * in its app and how a record there is found.
 */
export interface DeliverySender<Access extends { connectionId: string } = { connectionId: string }> {
  /** `integration_deliveries.provider`. */
  readonly provider: string;
  /** A usable access for the workspace. Throws `INTEGRATION_NOT_CONNECTED` / `INTEGRATION_RECONNECT_REQUIRED` as the connection services do. */
  open(tenantId: string): Promise<Access>;
  /** One row to the app. `marksDnc` = the workspace has the do-not-call automation on. */
  send(access: Access, row: DeliveryRow, marksDnc: boolean): Promise<Settled>;
  /** The first row that went through proves the connection. */
  markDelivered(tenantId: string, connectionId: string, now: Date): Promise<void>;
  /** Null for an error that is not this app's own answer. */
  failure(error: unknown): SendFailure | null;
}

/** The person and the stage of a row's event, or null when the lead, the history row or the stage is gone. */
export async function factsOf(row: DeliveryRow): Promise<{ person: LeadPerson; event: LeadEventFacts } | null> {
  if (!row.stageHistoryId) return null;
  const [history, lead] = await Promise.all([
    adminDb.stageHistory.findFirst({ where: { id: row.stageHistoryId, tenantId: row.tenantId }, select: { toStageId: true, lostReason: true, createdAt: true } }),
    adminDb.lead.findFirst({
      where: { id: row.leadId, tenantId: row.tenantId, deletedAt: null, mergedIntoId: null },
      select: { funnel: { select: { name: true } }, contact: { select: { firstName: true, lastName: true, email: true, phoneE164: true } } },
    }),
  ]);
  if (!history || !lead) return null;
  const stage = await adminDb.stage.findFirst({ where: { id: history.toStageId, tenantId: row.tenantId }, select: { name: true, type: true } });
  if (!stage) return null;
  return {
    person: lead.contact,
    event: { funnelName: lead.funnel.name, stageName: stage.name, stageType: stage.type, lostReason: history.lostReason, changedAt: history.createdAt },
  };
}

/** Whether a number is on the workspace's do-not-call list now. */
export async function dncListed(tenantId: string, phoneE164: string | null): Promise<boolean> {
  if (!phoneE164) return false;
  return (await adminDb.dncEntry.count({ where: { tenantId, e164: phoneE164 } })) > 0;
}

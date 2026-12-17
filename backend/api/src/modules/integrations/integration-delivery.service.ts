import { Injectable, Logger } from '@nestjs/common';
import { adminDb } from '@portal/db';
import { CONNECTION_CHECK_FAILURES, type IntegrationEvent, integrationGate } from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import { PlatformConfigService } from '../config';
import { JobQueues } from '../jobs';
import { AccessFailure, type HubSpotAccess, HubSpotConnectionService } from './hubspot-connection.service';
import {
  DELIVERY_MAX_AGE_MS,
  DELIVERY_MAX_ATTEMPTS,
  type LeadEventFacts,
  type LeadPerson,
  RECONNECT_WAIT_MS,
  contactLookup,
  dncProperties,
  fillEmpty,
  ownProperties,
  retryDelayMs,
  standardProperties,
} from './hubspot-contact';
import { HubSpotGateway, HubSpotRejected, HubSpotUnavailable, errorWords } from './hubspot.gateway';

const PROVIDER = 'hubspot';
const DNC_EVENT: IntegrationEvent = 'lead.dnc_changed';
/** Leads handed to the queue by one tick; the rest wait for the next. */
const TICK_LEADS = 500;
/** Rows of one lead sent by one job; a longer backlog continues on the next tick. */
const JOB_ROWS = 20;

export interface DeliveryTick {
  leads: number;
  queued: number;
  /** Connections still to be proved that were handed to the queue for a check. */
  checks: number;
}

export interface LeadSendOutcome {
  sent: number;
  skipped: number;
  ambiguous: number;
  failed: number;
  /** Rows left `pending` for a later try. */
  waiting: number;
}

interface DeliveryRow {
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

type Settled = { status: 'sent'; externalId: string } | { status: 'skipped' | 'ambiguous' | 'failed'; reason: string };

/**
 * Sends the outbox (ADR 0055 §7): each `integration_deliveries` row is one lead event owed to
 * the workspace's HubSpot account. The rows are written by the database as the lead changes;
 * `enqueueDue` (every minute) hands each lead with a due row to the `integrations` queue and
 * `sendForLead` sends that lead's rows oldest first. Crosses workspaces, so it runs on
 * `adminDb`; no query is open while HubSpot is asked.
 */
@Injectable()
export class IntegrationDeliveryService {
  private readonly log = new Logger(IntegrationDeliveryService.name);

  constructor(
    private readonly config: PlatformConfigService,
    private readonly connections: HubSpotConnectionService,
    private readonly hubspot: HubSpotGateway,
    private readonly queues: JobQueues,
  ) {}

  /** The `integration-deliveries` tick. The job id is the lead's, so a lead being sent is not queued twice. */
  async enqueueDue(now = new Date()): Promise<DeliveryTick> {
    const due = await adminDb.integrationDelivery.findMany({
      where: { status: 'pending', nextAttemptAt: { lte: now } },
      distinct: ['leadId'],
      select: { tenantId: true, leadId: true },
      orderBy: { nextAttemptAt: 'asc' },
      take: TICK_LEADS,
    });
    let queued = 0;
    for (const row of due) {
      const result = await this.queues.enqueueIntegrationDelivery(row.tenantId, row.leadId);
      if (result === 'queued' || result === 'requeued') queued += 1;
    }
    let checks = 0;
    for (const tenantId of await this.connections.dueForCheck(CONNECTION_CHECK_FAILURES, now)) {
      const result = await this.queues.enqueueIntegrationCheck(tenantId);
      if (result === 'queued' || result === 'requeued') checks += 1;
    }
    return { leads: due.length, queued, checks };
  }

  /**
   * One lead's pending rows, in the order the events happened. A row that has to wait stops
   * the lead there, so a later event never reaches HubSpot before an earlier one. A backfill
   * row that was only given a later slot (never tried) is not waiting on anything: once a newer
   * event of the lead is due it goes out first, at once, instead of holding that event back.
   */
  async sendForLead(tenantId: string, leadId: string, now = new Date()): Promise<LeadSendOutcome> {
    const outcome: LeadSendOutcome = { sent: 0, skipped: 0, ambiguous: 0, failed: 0, waiting: 0 };
    const rows: DeliveryRow[] = await adminDb.integrationDelivery.findMany({
      where: { tenantId, leadId, provider: PROVIDER, status: 'pending' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: JOB_ROWS,
    });
    if (rows.length === 0) return outcome;
    const count = (settled: Settled) => {
      outcome[settled.status] += 1;
    };

    const refusal = await this.refusalFor(tenantId, leadId);
    const switched = await adminDb.workspaceAutomation.findMany({ where: { tenantId, enabled: true }, select: { automationId: true, automation: { select: { event: true } } } });
    const enabled = new Set(switched.map((r) => r.automationId));
    // With the do-not-call automation on, every write says where the number stands, so a contact made for a listed number is marked from the start.
    const marksDnc = switched.some((r) => r.automation.event === DNC_EVENT);
    let access: HubSpotAccess | null = null;
    let proved = false;

    for (const row of rows) {
      if (row.nextAttemptAt > now && !(paced(row) && rows.some((r) => r.nextAttemptAt <= now))) {
        outcome.waiting += rows.length - rows.indexOf(row);
        break;
      }
      const early: Settled | null =
        now.getTime() - row.createdAt.getTime() > DELIVERY_MAX_AGE_MS
          ? { status: 'failed', reason: 'expired' }
          : !enabled.has(row.automationId)
            ? { status: 'skipped', reason: 'switched_off' }
            : (refusal(row.event as IntegrationEvent) ?? null);
      if (early) {
        await this.settle(row, early, now);
        count(early);
        continue;
      }
      try {
        access ??= await this.connections.accessFor(tenantId);
        const settled = row.event === DNC_EVENT ? await this.sendDnc(access, row) : await this.sendRow(access, row, marksDnc);
        await this.settle(row, settled, now);
        count(settled);
        if (settled.status === 'sent' && !proved) {
          await this.connections.markDelivered(tenantId, access.connectionId, now);
          proved = true;
        }
      } catch (error) {
        const settled = await this.afterError(row, error, now);
        if (settled) {
          count(settled);
          continue;
        }
        outcome.waiting += rows.length - rows.indexOf(row);
        break;
      }
    }
    return outcome;
  }

  /** Why nothing may be sent for this workspace or lead at all, per event; null when it may. */
  private async refusalFor(tenantId: string, leadId: string): Promise<(event: IntegrationEvent) => Settled | undefined> {
    const [limits, { flags }, lead] = await Promise.all([
      this.config.leadLimitsFor(tenantId),
      this.config.flagsFor(tenantId),
      adminDb.lead.findFirst({ where: { id: leadId, tenantId }, select: { deletedAt: true, mergedIntoId: true } }),
    ]);
    return (event) => {
      if (!lead || lead.deletedAt || lead.mergedIntoId) return { status: 'skipped', reason: 'lead_gone' };
      if (integrationGate(event, flags) !== 'ok') return { status: 'skipped', reason: 'not_available' };
      if (!limits.integrations) return { status: 'skipped', reason: 'not_in_plan' };
      return undefined;
    };
  }

  /**
   * One event to HubSpot (ADR 0055 §5, §6). A lead already linked goes to its contact by id.
   * Otherwise the contact is looked for by email, else phone: one match is updated (standard
   * fields only where it has none), none creates a contact, several change nothing.
   */
  private async sendRow(access: HubSpotAccess, row: DeliveryRow, marksDnc: boolean): Promise<Settled> {
    const facts = await this.factsOf(row);
    if (!facts) return { status: 'skipped', reason: 'lead_gone' };
    const token = access.accessToken;
    const own = { ...ownProperties(facts.event), ...(marksDnc ? dncProperties(await this.listed(row.tenantId, facts.person.phoneE164)) : {}) };
    const standard = standardProperties(facts.person);

    const link = await adminDb.integrationLink.findUnique({ where: { tenantId_provider_leadId: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId } } });
    if (link) {
      if ((await this.write(token, () => this.hubspot.updateContact(token, link.externalId, own))) === 'updated') return { status: 'sent', externalId: link.externalId };
      // The contact was deleted in HubSpot: the lead is looked for again, as if never sent.
      await adminDb.integrationLink.deleteMany({ where: { id: link.id } });
    }
    const shared = await this.sharedContact(token, row, own, link?.externalId);
    if (shared) return { status: 'sent', externalId: shared };

    const lookup = contactLookup(facts.person);
    const matches = lookup ? await this.hubspot.findContacts(token, lookup) : [];
    if (matches.length > 1) return { status: 'ambiguous', reason: lookup?.email ? 'several_by_email' : 'several_by_phone' };
    const match = matches[0];
    let externalId: string;
    if (match) {
      const result = await this.write(token, () => this.hubspot.updateContact(token, match.id, { ...fillEmpty(match.properties, standard), ...own }));
      // Found and gone in the same breath: the next try looks again.
      if (result === 'gone') throw new HubSpotUnavailable('update', 404, null, 'gone_after_match');
      externalId = match.id;
    } else {
      externalId = await this.write(token, () => this.hubspot.createContact(token, { ...standard, ...own }));
    }
    await this.link(row, externalId);
    return { status: 'sent', externalId };
  }

  /**
   * The contact another lead of the same person is linked to, written to and linked to this
   * lead as well. A hand-off leaves one person with a lead in each funnel; HubSpot's search
   * lags behind a create, so looking the second lead up could miss the contact the first one
   * just made and make another. Null when no other lead is linked, or its contact is gone.
   */
  private async sharedContact(token: string, row: DeliveryRow, own: Record<string, string>, tried?: string): Promise<string | null> {
    const lead = await adminDb.lead.findFirst({ where: { id: row.leadId, tenantId: row.tenantId }, select: { contactId: true } });
    if (!lead) return null;
    const others = await adminDb.lead.findMany({ where: { tenantId: row.tenantId, contactId: lead.contactId, id: { not: row.leadId } }, select: { id: true } });
    if (others.length === 0) return null;
    const theirs = await adminDb.integrationLink.findFirst({
      where: { tenantId: row.tenantId, provider: PROVIDER, leadId: { in: others.map((o) => o.id) } },
      orderBy: { createdAt: 'desc' },
    });
    // A dead link of the other lead is left for that lead's own next send to clear.
    if (!theirs || theirs.externalId === tried) return null;
    if ((await this.write(token, () => this.hubspot.updateContact(token, theirs.externalId, own))) !== 'updated') return null;
    await this.link(row, theirs.externalId);
    return theirs.externalId;
  }

  private async link(row: DeliveryRow, externalId: string): Promise<void> {
    await adminDb.integrationLink.upsert({
      where: { tenantId_provider_leadId: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId } },
      create: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId, externalId },
      update: { externalId },
    });
  }

  /**
   * A do-not-call change (ADR 0055 addendum). The contact is marked with where the number
   * stands on the list **now**, so a row for an add that is sent after the remove still ends
   * right. Only a contact that exists is marked: one match by the stored link, email or phone.
   * No contact is made to carry a do-not-call mark alone.
   */
  private async sendDnc(access: HubSpotAccess, row: DeliveryRow): Promise<Settled> {
    const lead = await adminDb.lead.findFirst({
      where: { id: row.leadId, tenantId: row.tenantId, deletedAt: null, mergedIntoId: null },
      select: { contact: { select: { firstName: true, lastName: true, email: true, phoneE164: true } } },
    });
    if (!lead) return { status: 'skipped', reason: 'lead_gone' };
    const token = access.accessToken;
    const own = dncProperties(await this.listed(row.tenantId, lead.contact.phoneE164));

    const link = await adminDb.integrationLink.findUnique({ where: { tenantId_provider_leadId: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId } } });
    if (link) {
      if ((await this.write(token, () => this.hubspot.updateContact(token, link.externalId, own))) === 'updated') return { status: 'sent', externalId: link.externalId };
      await adminDb.integrationLink.deleteMany({ where: { id: link.id } });
    }
    const shared = await this.sharedContact(token, row, own, link?.externalId);
    if (shared) return { status: 'sent', externalId: shared };
    const lookup = contactLookup(lead.contact);
    const matches = lookup ? await this.hubspot.findContacts(token, lookup) : [];
    if (matches.length > 1) return { status: 'ambiguous', reason: lookup?.email ? 'several_by_email' : 'several_by_phone' };
    const match = matches[0];
    if (!match) return { status: 'skipped', reason: 'no_contact' };
    if ((await this.write(token, () => this.hubspot.updateContact(token, match.id, own))) === 'gone') throw new HubSpotUnavailable('update', 404, null, 'gone_after_match');
    await this.link(row, match.id);
    return { status: 'sent', externalId: match.id };
  }

  private async listed(tenantId: string, phoneE164: string | null): Promise<boolean> {
    if (!phoneE164) return false;
    return (await adminDb.dncEntry.count({ where: { tenantId, e164: phoneE164 } })) > 0;
  }

  /**
   * A write that names our own properties. They are made the first time HubSpot refuses one
   * (a 400), then the write is tried once more; a second refusal is the caller's.
   */
  private async write<T>(token: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof HubSpotRejected) || error.status !== 400) throw error;
      await this.hubspot.ensureContactProperties(token);
      return send();
    }
  }

  private async factsOf(row: DeliveryRow): Promise<{ person: LeadPerson; event: LeadEventFacts } | null> {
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

  /** What an error means for the row: settled (the lead goes on to its next row), or null when it waits and the lead stops here. */
  private async afterError(row: DeliveryRow, error: unknown, now: Date): Promise<Settled | null> {
    if (error instanceof AppError && error.code === 'INTEGRATION_NOT_CONNECTED') {
      const settled: Settled = { status: 'skipped', reason: 'not_connected' };
      await this.settle(row, settled, now);
      return settled;
    }
    if (error instanceof AppError && error.code === 'INTEGRATION_RECONNECT_REQUIRED') {
      // Not an attempt: the row goes out once the owner connects again, or expires.
      await this.postpone(row, 'needs_reconnect', row.attempts, new Date(now.getTime() + RECONNECT_WAIT_MS));
      return null;
    }
    const seen = diagnose(error);
    if (error instanceof HubSpotRejected) {
      const settled: Settled = { status: 'failed', reason: `rejected_${error.status}` };
      await this.settle(row, settled, now, row.attempts + 1, seen);
      this.log.warn(`delivery ${row.id}: refused (${inWords(seen)})`);
      return settled;
    }
    const attempts = row.attempts + 1;
    if (attempts >= DELIVERY_MAX_ATTEMPTS) {
      const settled: Settled = { status: 'failed', reason: 'gave_up' };
      await this.settle(row, settled, now, attempts, seen);
      this.log.warn(`delivery ${row.id}: given up after ${attempts} tries (${inWords(seen)})`);
      return settled;
    }
    const retryAfter = error instanceof HubSpotUnavailable ? error.retryAfterMs : null;
    await this.postpone(row, 'unavailable', attempts, new Date(now.getTime() + retryDelayMs(attempts, retryAfter)), { seen, now });
    this.log.warn(`delivery ${row.id}: try ${attempts} did not go through (${inWords(seen)})`);
    return null;
  }

  /** `seen` is what a failed try met. A row that goes through keeps what its last failed try met. */
  private async settle(row: DeliveryRow, settled: Settled, now: Date, attempts = row.attempts + (settled.status === 'sent' ? 1 : 0), seen?: Diagnosis): Promise<void> {
    await adminDb.integrationDelivery.updateMany({
      where: { id: row.id, status: 'pending' },
      data: {
        status: settled.status,
        reason: settled.status === 'sent' ? null : settled.reason,
        externalId: settled.status === 'sent' ? settled.externalId : null,
        attempts,
        settledAt: now,
        ...(seen ? lastTry(seen, now) : {}),
      },
    });
  }

  private async postpone(row: DeliveryRow, reason: string, attempts: number, at: Date, failed?: { seen: Diagnosis; now: Date }): Promise<void> {
    await adminDb.integrationDelivery.updateMany({
      where: { id: row.id, status: 'pending' },
      data: { reason, attempts, nextAttemptAt: at, ...(failed ? lastTry(failed.seen, failed.now) : {}) },
    });
  }
}

/** A row given a later slot by a backfill and never tried: a postponed row carries a reason or an attempt. */
const paced = (row: DeliveryRow) => row.attempts === 0 && row.reason === null;

/** What a failed try met: which request of ours, the HTTP status when one came, and one short word for the cause. */
export interface Diagnosis {
  step: string | null;
  status: number | null;
  error: string | null;
}

/** Read from our own error types only, so no response body and nothing of the lead's can be in it. */
export function diagnose(error: unknown): Diagnosis {
  if (error instanceof HubSpotUnavailable || error instanceof HubSpotRejected) return { step: error.step, status: error.status, error: error.detail };
  const why = error instanceof AppError ? error.cause : null;
  if (why instanceof AccessFailure) return { step: why.step, status: why.status, error: why.detail };
  if (error instanceof AppError) return { step: null, status: null, error: error.code };
  // Ours, not HubSpot's: a query that failed, a bug.
  return { step: 'internal', status: null, error: errorWords(error instanceof Error ? error.name : null) ?? 'unknown' };
}

const lastTry = (seen: Diagnosis, now: Date) => ({ lastStep: seen.step, lastStatus: seen.status, lastError: seen.error, lastAttemptAt: now });

const inWords = (seen: Diagnosis) => [seen.step, seen.status === null ? null : `HTTP ${seen.status}`, seen.error].filter(Boolean).join(', ') || 'no cause known';

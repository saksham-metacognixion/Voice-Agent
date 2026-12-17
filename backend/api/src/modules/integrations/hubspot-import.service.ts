import { Injectable, Logger } from '@nestjs/common';
import { type Prisma, withWorkspace } from '@portal/db';
import {
  BACKFILL_PER_MINUTE,
  HUBSPOT_IMPORT_MAX_LEADS,
  HUBSPOT_IMPORT_MAX_READ,
  HUBSPOT_IMPORT_PAGE,
  HUBSPOT_IMPORT_STALE_MS,
  HUBSPOT_LEAD_SOURCE,
  type HubSpotImportBlock,
  type HubSpotImportFailure,
  type HubSpotImportRun,
  type HubSpotImportStatus,
  type HubSpotImportStop,
  type HubSpotListsResponse,
  type LeadLimits,
  type StartHubSpotImportRequest,
  hubspotContactPhones,
  hubspotImportBlockOf,
  integrationGate,
  toLeadPhone,
} from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';
import { JobQueues } from '../jobs';
import { type HubSpotAccess, HubSpotConnectionService } from './hubspot-connection.service';
import { type HubSpotContact, HubSpotGateway, HubSpotRejected, HubSpotUnavailable } from './hubspot.gateway';

const PROVIDER = 'hubspot';
type Db = Parameters<Parameters<typeof withWorkspace>[1]>[0];
type ImportRow = Prisma.IntegrationImportGetPayload<true>;

/** A page is up to `HUBSPOT_IMPORT_PAGE` people, each a handful of writes: longer than the 5 s default allows on a busy database. */
const PAGE_TX = { timeout: 20_000, maxWait: 10_000 };
/** HubSpot's burst limit is counted over ten seconds, so a 429 is waited out in place before the job gives the try up. */
const RATE_LIMIT_WAITS = 3;
const RATE_LIMIT_WAIT_MAX_MS = 15_000;
/** An access token lasts 30 minutes; a long run takes a new one well before that. */
const TOKEN_FRESH_MS = 15 * 60_000;

export type ImportRunOutcome = 'finished' | 'failed' | 'not_running';

/** Thrown inside a page's transaction to end the run as failed; nothing of the page is kept. */
class ImportEnded extends Error {
  constructor(readonly failure: HubSpotImportFailure) {
    super(`import ended: ${failure}`);
  }
}

/**
 * Contacts of one HubSpot list brought in as leads (ADR 0055, inbound). The owner picks a list
 * and a funnel; a job reads the list a page at a time and writes each page in one transaction
 * together with the run's counts and its place in the list, so a retry repeats nothing.
 *
 * A lead made here carries `consent_source: none`: it is on the board and nothing may ring it.
 * A person who already has a lead in the funnel is left as they are. Nothing is written to
 * HubSpot by a run; a contact's link is stored so later sends go to that same contact.
 *
 * As everywhere in this module, no query is open while HubSpot is asked.
 */
@Injectable()
export class HubSpotImportService {
  private readonly log = new Logger(HubSpotImportService.name);
  /** A seam for the tests: how a rate limit is waited out. */
  protected sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    private readonly hubspot: HubSpotGateway,
    private readonly connections: HubSpotConnectionService,
    private readonly config: PlatformConfigService,
    private readonly queues: JobQueues,
  ) {}

  /** GET /integrations/hubspot/lists: the account's contact lists, read from HubSpot now. */
  async lists(ctx: WorkspaceContext, query: string | null): Promise<HubSpotListsResponse> {
    await this.assertAllowed(ctx.workspaceId);
    const block = await withWorkspace(ctx, (db) => blockOf(db, ctx.workspaceId));
    if (block) throw blocked(block);
    const access = await this.connections.accessFor(ctx.workspaceId);
    try {
      const { lists, more } = await this.hubspot.searchLists(access.accessToken, query);
      return { items: lists, more };
    } catch (error) {
      throw asRequestError(error);
    }
  }

  /** GET /integrations/hubspot/import. */
  async status(ctx: WorkspaceContext): Promise<HubSpotImportStatus> {
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    return withWorkspace(ctx, async (db) => {
      const [block, row, stored] = await Promise.all([
        blockOf(db, ctx.workspaceId),
        db.integrationImport.findFirst({ where: { tenantId: ctx.workspaceId, provider: PROVIDER }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
        db.lead.count({ where: { tenantId: ctx.workspaceId, deletedAt: null } }),
      ]);
      return { block, run: row ? await runView(db, row) : null, room: Math.max(0, limits.max_leads - stored), max_leads: HUBSPOT_IMPORT_MAX_LEADS };
    });
  }

  /**
   * POST /integrations/hubspot/import. The list is read from HubSpot before anything is
   * written, so a run never starts on a list that is not there. One run at a time: the
   * partial unique index is the rule, the look under the lock is the friendly answer.
   */
  async start(ctx: WorkspaceContext, input: StartHubSpotImportRequest): Promise<HubSpotImportStatus> {
    const limits = await this.assertAllowed(ctx.workspaceId);
    const before = await withWorkspace(ctx, async (db) => ({
      block: await blockOf(db, ctx.workspaceId),
      funnel: await db.funnel.findFirst({ where: { id: input.funnel_id, tenantId: ctx.workspaceId }, select: { id: true, status: true, entryStageId: true } }),
    }));
    if (before.block) throw blocked(before.block);
    if (!before.funnel) throw invalid('funnel_id', 'That funnel was not found.');
    if (before.funnel.status !== 'active') throw invalid('funnel_id', 'That funnel is archived and takes no new leads.');

    const access = await this.connections.accessFor(ctx.workspaceId);
    let list: Awaited<ReturnType<HubSpotGateway['list']>>;
    try {
      list = await this.hubspot.list(access.accessToken, input.list_id);
    } catch (error) {
      throw asRequestError(error);
    }
    if (!list) throw invalid('list_id', 'That list was not found in HubSpot.');

    const now = new Date();
    const id = await withWorkspace(ctx, async (db) => {
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'integration-import:' + ctx.workspaceId}))`;
      const running = await db.integrationImport.findFirst({ where: { tenantId: ctx.workspaceId, provider: PROVIDER, status: 'running' }, select: { id: true, updatedAt: true } });
      if (running) {
        if (now.getTime() - running.updatedAt.getTime() < HUBSPOT_IMPORT_STALE_MS) throw new AppError('IMPORT_IN_PROGRESS', 'Contacts are already being brought in. Wait for that to finish.');
        // Its worker is gone: the leads it made stay, and the new run skips them.
        await db.integrationImport.update({ where: { id: running.id }, data: { status: 'failed', failure: 'interrupted', finishedAt: now } });
      }
      const stored = await db.lead.count({ where: { tenantId: ctx.workspaceId, deletedAt: null } });
      if (stored >= limits.max_leads) throw planLimit(limits);
      const row = await db.integrationImport.create({
        data: { tenantId: ctx.workspaceId, provider: PROVIDER, externalListId: list.id, externalListName: list.name.slice(0, 200), externalListSize: list.size, funnelId: input.funnel_id, startedBy: ctx.userId },
        select: { id: true },
      });
      await db.auditLog.create({
        data: {
          tenantId: ctx.workspaceId,
          actorUserId: ctx.userId,
          action: 'integration.import_started',
          targetType: 'integration_import',
          targetId: row.id,
          ip: ctx.ip ?? null,
          metaJson: { provider: PROVIDER, list: list.id, list_size: list.size, funnel_id: input.funnel_id, request_id: ctx.requestId ?? null },
        },
      });
      return row.id;
    });

    const queued = await this.queues.enqueueIntegrationImport(ctx.workspaceId, id);
    if (queued === 'failed') {
      await this.end(ctx.workspaceId, id, 'unreachable');
      throw new AppError('UPSTREAM_UNAVAILABLE', 'We could not start bringing the contacts in. Please try again in a moment.');
    }
    return this.status(ctx);
  }

  /**
   * The `integration-import` job. Reads and writes a page at a time until the list ends, a cap
   * is reached or the run cannot go on. An answer HubSpot did not give is thrown for the queue
   * to try again, and on the queue's last try the run is closed as failed instead.
   */
  async run(workspaceId: string, importId: string, lastTry = false): Promise<ImportRunOutcome> {
    try {
      return await this.pages(workspaceId, importId);
    } catch (error) {
      if (error instanceof ImportEnded) {
        await this.end(workspaceId, importId, error.failure);
        return 'failed';
      }
      const failure = failureOf(error);
      if (failure || lastTry) {
        this.log.warn(`hubspot import ${importId} ended: ${failure ?? 'unreachable'} (${error instanceof Error ? error.message : 'unknown error'})`);
        await this.end(workspaceId, importId, failure ?? 'unreachable');
        return 'failed';
      }
      throw error;
    }
  }

  private async pages(workspaceId: string, importId: string): Promise<ImportRunOutcome> {
    let access: HubSpotAccess | null = null;
    let accessAt = 0;
    for (;;) {
      const row = await withWorkspace(workspaceId, (db) => db.integrationImport.findFirst({ where: { id: importId, tenantId: workspaceId } }));
      if (!row || row.status !== 'running') return 'not_running';

      // Asked for every page: a downgrade or a switched-off flag stops a run already going.
      const [limits, { flags }] = await Promise.all([this.config.leadLimitsFor(workspaceId), this.config.flagsFor(workspaceId)]);
      if (integrationGate('lead.created', flags) !== 'ok' || !limits.integrations) throw new ImportEnded('not_in_plan');

      if (!access || Date.now() - accessAt > TOKEN_FRESH_MS) {
        access = await this.connections.accessFor(workspaceId);
        accessAt = Date.now();
      }
      const token = access.accessToken;
      const page = await this.patient(() => this.hubspot.listMembers(token, row.externalListId, row.cursor, HUBSPOT_IMPORT_PAGE));
      if (!page) throw new ImportEnded('list_gone');
      const contacts = page.ids.length ? await this.patient(() => this.hubspot.readContacts(token, page.ids)) : [];

      const finished = await withWorkspace(workspaceId, (db) => this.commitPage(db, row, page, contacts, limits), PAGE_TX);
      if (finished) return 'finished';
    }
  }

  /**
   * One page: the leads, the links, the counts and the run's new place, together. True when
   * the run is over (the list ended, a cap was reached, or another run took its place).
   */
  private async commitPage(db: Db, row: ImportRow, page: { ids: string[]; next: string | null }, contacts: HubSpotContact[], limits: LeadLimits): Promise<boolean> {
    const workspaceId = row.tenantId;
    // The lock every new lead takes: the plan's count cannot be passed by a lead made beside this page.
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'leads:' + workspaceId}))`;
    const current = await db.integrationImport.findFirst({ where: { id: row.id, tenantId: workspaceId }, select: { status: true, cursor: true } });
    if (!current || current.status !== 'running' || current.cursor !== row.cursor) return true;

    const funnel = row.funnelId ? await db.funnel.findFirst({ where: { id: row.funnelId, tenantId: workspaceId, status: 'active' }, select: { id: true, entryStageId: true } }) : null;
    if (!funnel) throw new ImportEnded('funnel_gone');
    const stages = await db.stage.findMany({ where: { funnelId: funnel.id, deletedAt: null, type: 'open' }, orderBy: { position: 'asc' }, select: { id: true } });
    const stage = stages.find((s) => s.id === funnel.entryStageId) ?? stages[0];
    if (!stage) throw new ImportEnded('funnel_gone');
    const tenant = await db.tenant.findUniqueOrThrow({ where: { id: workspaceId }, select: { country: true } });
    let room = limits.max_leads - (await db.lead.count({ where: { tenantId: workspaceId, deletedAt: null } }));

    // The contacts of this page that already are a lead of the funnel, by the link stored when they came in or were sent.
    const links = page.ids.length ? await db.integrationLink.findMany({ where: { tenantId: workspaceId, provider: PROVIDER, externalId: { in: page.ids } }, select: { leadId: true, externalId: true } }) : [];
    const linkedHere = links.length ? await db.lead.findMany({ where: { id: { in: links.map((l) => l.leadId) }, tenantId: workspaceId, funnelId: funnel.id, deletedAt: null }, select: { id: true, contactId: true } }) : [];
    const here = new Map(linkedHere.map((l) => [l.id, l]));
    // A HubSpot contact → its lead in this funnel (the newest link wins when a contact has two).
    const known = new Map<string, { id: string; contactId: string }>();
    for (const link of links) {
      const lead = here.get(link.leadId);
      if (lead) known.set(link.externalId, lead);
    }
    const actor = row.startedBy ? { actorType: 'user', actorUserId: row.startedBy } : { actorType: 'system', actorUserId: null };
    // An existing lead had an empty detail filled: said on its timeline by field name, never by value.
    const filledOn = async (leadId: string, fields: string[]): Promise<void> => {
      if (!fields.length) return;
      await db.leadActivity.create({ data: { tenantId: workspaceId, leadId, type: 'field_update', payloadJson: { via: 'hubspot_import', import_id: row.id, filled: fields }, ...actor } });
      counts.updated += 1;
    };

    const byId = new Map(contacts.map((c) => [c.id, c]));
    const counts = { read: 0, created: 0, existing: 0, updated: 0, noPhone: 0, invalidPhone: 0, gone: 0 };
    const made: string[] = [];
    let stopped: HubSpotImportStop | null = null;
    const now = new Date();

    for (const externalId of page.ids) {
      if (row.readCount + counts.read >= HUBSPOT_IMPORT_MAX_READ) {
        stopped = 'max_read';
        break;
      }
      const contact = byId.get(externalId);
      const person = contact ? personOf(contact, tenant.country) : null;
      if (!contact || !person) {
        counts.read += 1;
        counts.gone += 1;
        continue;
      }
      const linked = known.get(externalId);
      if (linked) {
        // Only what is empty is filled. The phone, the stage, the owner, the tags and the consent are never read from HubSpot here.
        await filledOn(linked.id, await fillEmpty(db, linked.contactId, person));
        counts.read += 1;
        counts.existing += 1;
        continue;
      }
      if (person.phone === 'none' || person.phone === 'invalid') {
        counts.read += 1;
        if (person.phone === 'none') counts.noPhone += 1;
        else counts.invalidPhone += 1;
        continue;
      }
      const { contact: held, filled } = await contactFor(db, workspaceId, person.phone, person);
      const theirs = await db.lead.findFirst({ where: { tenantId: workspaceId, contactId: held.id, funnelId: funnel.id, deletedAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true } });
      if (theirs) {
        // Known by the phone number: later sends for that lead go to this contact.
        await db.integrationLink.createMany({ data: [{ tenantId: workspaceId, provider: PROVIDER, leadId: theirs.id, externalId }], skipDuplicates: true });
        await filledOn(theirs.id, filled);
        counts.read += 1;
        counts.existing += 1;
        continue;
      }
      // Neither cap counts the person it stopped at: another run starts with them.
      if (room <= 0) {
        stopped = 'plan_limit';
        break;
      }
      if (row.createdCount + counts.created >= HUBSPOT_IMPORT_MAX_LEADS) {
        stopped = 'max_leads';
        break;
      }
      const lead = await db.lead.create({
        data: { tenantId: workspaceId, contactId: held.id, funnelId: funnel.id, stageId: stage.id, source: HUBSPOT_LEAD_SOURCE, consentSource: 'none', enteredStageAt: now },
        select: { id: true },
      });
      await db.stageHistory.create({ data: { tenantId: workspaceId, leadId: lead.id, funnelId: funnel.id, toStageId: stage.id, decision: 'entry', ...actor } });
      await db.leadActivity.create({
        data: { tenantId: workspaceId, leadId: lead.id, type: 'stage', payloadJson: { decision: 'entry', via: 'hubspot_import', to_stage_id: stage.id, import_id: row.id }, ...actor },
      });
      await db.integrationLink.create({ data: { tenantId: workspaceId, provider: PROVIDER, leadId: lead.id, externalId } });
      made.push(lead.id);
      room -= 1;
      counts.read += 1;
      counts.created += 1;
    }

    // The "new lead" send the outbox trigger queued for each of them is spread like a backfill, so a large list is not written to HubSpot in one burst.
    for (let i = 0; i < made.length; i += BACKFILL_PER_MINUTE) {
      const minutes = Math.floor((row.createdCount + i) / BACKFILL_PER_MINUTE);
      if (minutes === 0) continue;
      await db.integrationDelivery.updateMany({
        where: { tenantId: workspaceId, provider: PROVIDER, status: 'pending', attempts: 0, leadId: { in: made.slice(i, i + BACKFILL_PER_MINUTE) } },
        data: { nextAttemptAt: new Date(now.getTime() + minutes * 60_000) },
      });
    }

    const finished = stopped !== null || page.next === null;
    await db.integrationImport.update({
      where: { id: row.id },
      data: {
        cursor: page.next,
        readCount: { increment: counts.read },
        createdCount: { increment: counts.created },
        existingCount: { increment: counts.existing },
        updatedCount: { increment: counts.updated },
        noPhoneCount: { increment: counts.noPhone },
        invalidPhoneCount: { increment: counts.invalidPhone },
        goneCount: { increment: counts.gone },
        ...(finished ? { status: 'done', stopped, finishedAt: now } : {}),
      },
    });
    if (finished) {
      await db.auditLog.create({
        data: {
          tenantId: workspaceId,
          actorUserId: null,
          action: 'integration.import_finished',
          targetType: 'integration_import',
          targetId: row.id,
          ip: null,
          metaJson: { provider: PROVIDER, list: row.externalListId, read: row.readCount + counts.read, created: row.createdCount + counts.created, updated: row.updatedCount + counts.updated, stopped },
        },
      });
    }
    return finished;
  }

  /** Closes a run that is still going as failed. What it brought in stays. */
  private async end(workspaceId: string, importId: string, failure: HubSpotImportFailure): Promise<void> {
    await withWorkspace(workspaceId, async (db) => {
      const { count } = await db.integrationImport.updateMany({ where: { id: importId, tenantId: workspaceId, status: 'running' }, data: { status: 'failed', failure, finishedAt: new Date() } });
      if (count === 0) return;
      await db.auditLog.create({
        data: { tenantId: workspaceId, actorUserId: null, action: 'integration.import_failed', targetType: 'integration_import', targetId: importId, ip: null, metaJson: { provider: PROVIDER, failure } },
      });
    });
  }

  /** The flags and the plan, as connecting needs them. The plan's limits, for the caller's count. */
  private async assertAllowed(workspaceId: string): Promise<LeadLimits> {
    const [limits, { flags }] = await Promise.all([this.config.leadLimitsFor(workspaceId), this.config.flagsFor(workspaceId)]);
    if (integrationGate('lead.created', flags) !== 'ok') throw new AppError('LEADS_DISABLED', 'Leads is not available for this workspace yet.');
    if (!limits.integrations) throw new AppError('INTEGRATION_NOT_IN_PLAN', 'Integrations are included from the Growth pack up. Buy a larger pack to use them.');
    return limits;
  }

  /** A request HubSpot answered "too many" is asked again after the wait it named, a few times. */
  private async patient<T>(ask: () => Promise<T>): Promise<T> {
    for (let waits = 0; ; waits += 1) {
      try {
        return await ask();
      } catch (error) {
        if (!(error instanceof HubSpotUnavailable) || error.status !== 429 || waits >= RATE_LIMIT_WAITS) throw error;
        await this.sleep(Math.min(error.retryAfterMs ?? 10_000, RATE_LIMIT_WAIT_MAX_MS));
      }
    }
  }
}

/** Why a run cannot go on whatever is tried again; null for a failure a later try may not meet. */
function failureOf(error: unknown): HubSpotImportFailure | null {
  if (error instanceof AppError) {
    if (error.code === 'INTEGRATION_NOT_CONNECTED' || error.code === 'INTEGRATION_RECONNECT_REQUIRED' || error.code === 'NOT_CONFIGURED') return 'not_connected';
    return null;
  }
  if (error instanceof HubSpotRejected) return error.status === 403 ? 'permission' : 'unreachable';
  return null;
}

/** A gateway error as a route answers it. Never HubSpot's words. */
function asRequestError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof HubSpotRejected && error.status === 403) return blocked('permission_missing');
  return new AppError('UPSTREAM_UNAVAILABLE', 'We could not reach HubSpot. Please try again in a moment.');
}

function blocked(block: HubSpotImportBlock): AppError {
  if (block === 'not_connected') return new AppError('INTEGRATION_NOT_CONNECTED', 'HubSpot is not connected.');
  if (block === 'needs_reconnect') return new AppError('INTEGRATION_RECONNECT_REQUIRED', 'HubSpot stopped accepting our access. Connect it again.');
  return new AppError('INTEGRATION_PERMISSION_MISSING', 'Connect HubSpot again to let Oraly read your segments.');
}

function planLimit(limits: LeadLimits): AppError {
  return new AppError('PLAN_LIMIT', `Your plan stores ${limits.max_leads.toLocaleString('en-US')} leads and all of them are in use. Delete leads you no longer need, or move to a larger plan.`);
}

function invalid(field: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', message, [{ field, message }]);
}

async function blockOf(db: Db, workspaceId: string): Promise<HubSpotImportBlock | null> {
  const connection = await db.integrationConnection.findFirst({ where: { tenantId: workspaceId, provider: PROVIDER }, select: { status: true, scopes: true } });
  return hubspotImportBlockOf({ connection });
}

async function runView(db: Db, row: ImportRow): Promise<HubSpotImportRun> {
  const funnel = row.funnelId ? await db.funnel.findFirst({ where: { id: row.funnelId, tenantId: row.tenantId }, select: { id: true, name: true } }) : null;
  return {
    id: row.id,
    status: row.status as HubSpotImportRun['status'],
    list: { id: row.externalListId, name: row.externalListName, size: row.externalListSize },
    funnel,
    counts: { read: row.readCount, created: row.createdCount, existing: row.existingCount, updated: row.updatedCount, no_phone: row.noPhoneCount, invalid_phone: row.invalidPhoneCount, gone: row.goneCount },
    stopped: (row.stopped as HubSpotImportStop | null) ?? null,
    failure: (row.failure as HubSpotImportFailure | null) ?? null,
    started_at: row.createdAt.toISOString(),
    finished_at: row.finishedAt?.toISOString() ?? null,
  };
}

interface Person {
  phone: { e164: string; type: string } | 'none' | 'invalid';
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}

/** A HubSpot contact as we keep a person. The phone is the first of its numbers that is a real one. */
function personOf(contact: HubSpotContact, country: string | null): Person {
  const phones = hubspotContactPhones(contact.properties);
  const phone = phones.map((p) => toLeadPhone(p, country)).find((p) => p !== null);
  const email = contact.properties.email?.trim().toLowerCase() ?? '';
  return {
    phone: phone ?? (phones.length ? 'invalid' : 'none'),
    firstName: clip(contact.properties.firstname),
    lastName: clip(contact.properties.lastname),
    email: email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
  };
}

const clip = (value: string | null | undefined): string | null => (value?.trim() ? value.trim().slice(0, 120) : null);

const FILLABLE = ['firstName', 'lastName', 'email'] as const;

/**
 * The person behind a phone, as `LeadsService` finds or makes them. `filled` names the details
 * of a person who was already here that were empty and are not any more; a new person has none.
 */
async function contactFor(db: Db, workspaceId: string, phone: { e164: string; type: string }, person: Person) {
  const details = { firstName: person.firstName, lastName: person.lastName, email: person.email };
  const { count } = await db.contact.createMany({ data: [{ tenantId: workspaceId, phoneE164: phone.e164, phoneType: phone.type, ...details }], skipDuplicates: true });
  const contact = await db.contact.findUniqueOrThrow({ where: { tenantId_phoneE164: { tenantId: workspaceId, phoneE164: phone.e164 } } });
  if (count > 0) return { contact, filled: [] as string[] };
  if (!contact.phoneType) await db.contact.update({ where: { id: contact.id }, data: { phoneType: phone.type } });
  return { contact, filled: await fillEmpty(db, contact.id, person) };
}

/**
 * Fills a person's empty name and email from the HubSpot contact and answers which ones.
 * A detail that holds anything is left as it is: what was typed or changed in Oraly wins, always.
 * The write names the empty value again, so a detail typed between the read and the write stays.
 */
async function fillEmpty(db: Db, contactId: string, person: Person): Promise<string[]> {
  const contact = await db.contact.findUnique({ where: { id: contactId }, select: { firstName: true, lastName: true, email: true } });
  if (!contact) return [];
  const filled: string[] = [];
  for (const key of FILLABLE) {
    const value = person[key];
    if (!value || contact[key]?.trim()) continue;
    const { count } = await db.contact.updateMany({ where: { id: contactId, OR: [{ [key]: null }, { [key]: '' }] }, data: { [key]: value } });
    if (count > 0) filled.push(FILLED_NAME[key]);
  }
  return filled;
}

const FILLED_NAME = { firstName: 'first_name', lastName: 'last_name', email: 'email' } as const;

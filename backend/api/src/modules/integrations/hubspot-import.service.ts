import { Injectable, Logger } from '@nestjs/common';
import { withWorkspace } from '@portal/db';
import {
  HUBSPOT_IMPORT_MAX_LEADS,
  HUBSPOT_IMPORT_MAX_READ,
  HUBSPOT_IMPORT_PAGE,
  HUBSPOT_IMPORT_STALE_MS,
  HUBSPOT_LEAD_SOURCE,
  type HubSpotImportBlock,
  type HubSpotImportFailure,
  type HubSpotImportStatus,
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
import { type Db, type ImportPerson, type ImportRow, type ImportSource, ImportEnded, PAGE_TX, clip, commitImportPage, endImport, importEmail, invalid, planLimit, runView } from './lead-import';
import { type HubSpotContact, HubSpotGateway, HubSpotRejected, HubSpotUnavailable } from './hubspot.gateway';

const PROVIDER = 'hubspot';
const SOURCE: ImportSource = { provider: PROVIDER, source: HUBSPOT_LEAD_SOURCE, via: 'hubspot_import', maxRead: HUBSPOT_IMPORT_MAX_READ, maxLeads: HUBSPOT_IMPORT_MAX_LEADS };

/** HubSpot's burst limit is counted over ten seconds, so a 429 is waited out in place before the job gives the try up. */
const RATE_LIMIT_WAITS = 3;
const RATE_LIMIT_WAIT_MAX_MS = 15_000;
/** An access token lasts 30 minutes; a long run takes a new one well before that. */
const TOKEN_FRESH_MS = 15 * 60_000;

export type ImportRunOutcome = 'finished' | 'failed' | 'not_running';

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

  private async commitPage(db: Db, row: ImportRow, page: { ids: string[]; next: string | null }, contacts: HubSpotContact[], limits: LeadLimits): Promise<boolean> {
    const tenant = await db.tenant.findUniqueOrThrow({ where: { id: row.tenantId }, select: { country: true } });
    const byId = new Map(contacts.map((c) => [c.id, c]));
    const entries = page.ids.map((externalId) => {
      const contact = byId.get(externalId);
      return { externalId, person: contact ? personOf(contact, tenant.country) : null };
    });
    return commitImportPage(db, row, { entries, next: page.next }, limits, SOURCE);
  }

  /** Closes a run that is still going as failed. What it brought in stays. */
  private end(workspaceId: string, importId: string, failure: HubSpotImportFailure): Promise<void> {
    return endImport(workspaceId, importId, failure, PROVIDER);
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

async function blockOf(db: Db, workspaceId: string): Promise<HubSpotImportBlock | null> {
  const connection = await db.integrationConnection.findFirst({ where: { tenantId: workspaceId, provider: PROVIDER }, select: { status: true, scopes: true } });
  return hubspotImportBlockOf({ connection });
}

/** A HubSpot contact as we keep a person. The phone is the first of its numbers that is a real one. */
function personOf(contact: HubSpotContact, country: string | null): ImportPerson {
  const phones = hubspotContactPhones(contact.properties);
  const phone = phones.map((p) => toLeadPhone(p, country)).find((p) => p !== null);
  return { phone: phone ?? (phones.length ? 'invalid' : 'none'), firstName: clip(contact.properties.firstname), lastName: clip(contact.properties.lastname), email: importEmail(contact.properties.email) };
}

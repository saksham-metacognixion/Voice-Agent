import { Injectable, Logger } from '@nestjs/common';
import { withWorkspace } from '@portal/db';
import {
  HUBSPOT_IMPORT_MAX_LEADS,
  HUBSPOT_IMPORT_MAX_READ,
  HUBSPOT_IMPORT_STALE_MS,
  type HubSpotImportBlock,
  type HubSpotImportFailure,
  type HubSpotImportStatus,
  type LeadLimits,
  type StartZohoImportRequest,
  ZOHO_IMPORT_PAGE,
  ZOHO_LEAD_SOURCE,
  type ZohoViewsResponse,
  integrationGate,
  toLeadPhone,
  zohoImportBlockOf,
  zohoLeadPhones,
} from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';
import { JobQueues } from '../jobs';
import type { ImportRunOutcome } from './hubspot-import.service';
import { type Db, type ImportPerson, type ImportSource, ImportEnded, PAGE_TX, clip, commitImportPage, endImport, importEmail, invalid, planLimit, runView } from './lead-import';
import { ZohoConnectionService } from './zoho-connection.service';
import { type ZohoLead, ZohoGateway, ZohoRejected, ZohoUnavailable } from './zoho.gateway';

const PROVIDER = 'zoho';
const SOURCE: ImportSource = { provider: PROVIDER, source: ZOHO_LEAD_SOURCE, via: 'zoho_import', maxRead: HUBSPOT_IMPORT_MAX_READ, maxLeads: HUBSPOT_IMPORT_MAX_LEADS };
/** A request Zoho answered "too many" is waited out in place before the job gives the try up. */
const RATE_LIMIT_WAITS = 3;
const RATE_LIMIT_WAIT_MAX_MS = 15_000;

/**
 * The leads of one view of Zoho CRM's Leads module brought in as leads (ADR 0056, inbound).
 * The owner picks a view and a funnel; a job reads the view a page at a time and writes each
 * page in one transaction with the run's counts and its place, so a retry repeats nothing.
 * The writing is `commitImportPage`, the same rules as a HubSpot list: `consent_source: none`,
 * a person already in the funnel left as they are, only an empty name or email filled.
 *
 * Nothing is written to Zoho by a run. A lead's link is stored, so later sends go to that
 * same Zoho lead. Converted leads are not in a view's answer and are not brought in.
 *
 * No query is open while Zoho is asked.
 */
@Injectable()
export class ZohoImportService {
  private readonly log = new Logger(ZohoImportService.name);
  /** A seam for the tests: how a rate limit is waited out. */
  protected sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    private readonly zoho: ZohoGateway,
    private readonly connections: ZohoConnectionService,
    private readonly config: PlatformConfigService,
    private readonly queues: JobQueues,
  ) {}

  /** GET /integrations/zoho/views: the views of the account's Leads module, read from Zoho now. */
  async views(ctx: WorkspaceContext): Promise<ZohoViewsResponse> {
    await this.assertAllowed(ctx.workspaceId);
    const block = await withWorkspace(ctx, (db) => blockOf(db, ctx.workspaceId));
    if (block) throw blocked(block);
    const access = await this.connections.accessFor(ctx.workspaceId);
    try {
      return { items: await this.zoho.leadViews(access.apiDomain, access.accessToken) };
    } catch (error) {
      if (error instanceof ZohoUnavailable && error.status === 401) this.connections.forgetToken(access);
      throw asRequestError(error);
    }
  }

  /** GET /integrations/zoho/import. */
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
   * POST /integrations/zoho/import. The view is looked for in Zoho before anything is written,
   * so a run never starts on a view that is not there. One run at a time, as for HubSpot.
   */
  async start(ctx: WorkspaceContext, input: StartZohoImportRequest): Promise<HubSpotImportStatus> {
    const limits = await this.assertAllowed(ctx.workspaceId);
    const before = await withWorkspace(ctx, async (db) => ({
      block: await blockOf(db, ctx.workspaceId),
      funnel: await db.funnel.findFirst({ where: { id: input.funnel_id, tenantId: ctx.workspaceId }, select: { id: true, status: true } }),
    }));
    if (before.block) throw blocked(before.block);
    if (!before.funnel) throw invalid('funnel_id', 'That funnel was not found.');
    if (before.funnel.status !== 'active') throw invalid('funnel_id', 'That funnel is archived and takes no new leads.');

    const access = await this.connections.accessFor(ctx.workspaceId);
    let view: { id: string; name: string } | undefined;
    try {
      view = (await this.zoho.leadViews(access.apiDomain, access.accessToken)).find((v) => v.id === input.view_id);
    } catch (error) {
      if (error instanceof ZohoUnavailable && error.status === 401) this.connections.forgetToken(access);
      throw asRequestError(error);
    }
    if (!view) throw invalid('view_id', 'That view was not found in Zoho CRM.');
    const found = view;

    const now = new Date();
    const id = await withWorkspace(ctx, async (db) => {
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'integration-import:' + ctx.workspaceId}))`;
      const running = await db.integrationImport.findFirst({ where: { tenantId: ctx.workspaceId, provider: PROVIDER, status: 'running' }, select: { id: true, updatedAt: true } });
      if (running) {
        if (now.getTime() - running.updatedAt.getTime() < HUBSPOT_IMPORT_STALE_MS) throw new AppError('IMPORT_IN_PROGRESS', 'Leads are already being brought in. Wait for that to finish.');
        // Its worker is gone: the leads it made stay, and the new run skips them.
        await db.integrationImport.update({ where: { id: running.id }, data: { status: 'failed', failure: 'interrupted', finishedAt: now } });
      }
      const stored = await db.lead.count({ where: { tenantId: ctx.workspaceId, deletedAt: null } });
      if (stored >= limits.max_leads) throw planLimit(limits);
      const row = await db.integrationImport.create({
        data: { tenantId: ctx.workspaceId, provider: PROVIDER, externalListId: found.id, externalListName: found.name.slice(0, 200), externalListSize: null, funnelId: input.funnel_id, startedBy: ctx.userId },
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
          metaJson: { provider: PROVIDER, list: found.id, funnel_id: input.funnel_id, request_id: ctx.requestId ?? null },
        },
      });
      return row.id;
    });

    const queued = await this.queues.enqueueIntegrationImport(ctx.workspaceId, id, PROVIDER);
    if (queued === 'failed') {
      await endImport(ctx.workspaceId, id, 'unreachable', PROVIDER);
      throw new AppError('UPSTREAM_UNAVAILABLE', 'We could not start bringing the leads in. Please try again in a moment.');
    }
    return this.status(ctx);
  }

  /**
   * The `integration-import` job for a Zoho run. An answer Zoho did not give is thrown for
   * the queue to try again, and on the queue's last try the run is closed as failed instead.
   */
  async run(workspaceId: string, importId: string, lastTry = false): Promise<ImportRunOutcome> {
    try {
      return await this.pages(workspaceId, importId);
    } catch (error) {
      if (error instanceof ImportEnded) {
        await endImport(workspaceId, importId, error.failure, PROVIDER);
        return 'failed';
      }
      const failure = failureOf(error);
      if (failure || lastTry) {
        this.log.warn(`zoho import ${importId} ended: ${failure ?? 'unreachable'} (${error instanceof Error ? error.message : 'unknown error'})`);
        await endImport(workspaceId, importId, failure ?? 'unreachable', PROVIDER);
        return 'failed';
      }
      throw error;
    }
  }

  private async pages(workspaceId: string, importId: string): Promise<ImportRunOutcome> {
    for (;;) {
      const row = await withWorkspace(workspaceId, (db) => db.integrationImport.findFirst({ where: { id: importId, tenantId: workspaceId } }));
      if (!row || row.status !== 'running') return 'not_running';

      // Asked for every page: a downgrade or a switched-off flag stops a run already going.
      const [limits, { flags }] = await Promise.all([this.config.leadLimitsFor(workspaceId), this.config.flagsFor(workspaceId)]);
      if (integrationGate('lead.created', flags) !== 'ok' || !limits.integrations) throw new ImportEnded('not_in_plan');

      // Kept for its hour by the connection service, so asking per page costs Zoho nothing.
      const access = await this.connections.accessFor(workspaceId);
      let page: Awaited<ReturnType<ZohoGateway['viewLeads']>>;
      try {
        page = await this.patient(() => this.zoho.viewLeads(access.apiDomain, access.accessToken, row.externalListId, row.cursor, ZOHO_IMPORT_PAGE));
      } catch (error) {
        if (error instanceof ZohoUnavailable && error.status === 401) this.connections.forgetToken(access);
        throw error;
      }
      if (!page) throw new ImportEnded('list_gone');
      const { leads, next, capped } = page;

      const finished = await withWorkspace(
        workspaceId,
        async (db) => {
          const tenant = await db.tenant.findUniqueOrThrow({ where: { id: workspaceId }, select: { country: true } });
          const entries = leads.map((lead) => ({ externalId: lead.id, person: personOf(lead, tenant.country) }));
          return commitImportPage(db, row, { entries, next, capped }, limits, SOURCE);
        },
        PAGE_TX,
      );
      if (finished) return 'finished';
    }
  }

  private async assertAllowed(workspaceId: string): Promise<LeadLimits> {
    const [limits, { flags }] = await Promise.all([this.config.leadLimitsFor(workspaceId), this.config.flagsFor(workspaceId)]);
    if (integrationGate('lead.created', flags) !== 'ok') throw new AppError('LEADS_DISABLED', 'Leads is not available for this workspace yet.');
    if (!limits.integrations) throw new AppError('INTEGRATION_NOT_IN_PLAN', 'Integrations are included from the Growth pack up. Buy a larger pack to use them.');
    return limits;
  }

  private async patient<T>(ask: () => Promise<T>): Promise<T> {
    for (let waits = 0; ; waits += 1) {
      try {
        return await ask();
      } catch (error) {
        if (!(error instanceof ZohoUnavailable) || error.status !== 429 || waits >= RATE_LIMIT_WAITS) throw error;
        await this.sleep(Math.min(error.retryAfterMs ?? 10_000, RATE_LIMIT_WAIT_MAX_MS));
      }
    }
  }
}

/** Zoho's codes for a grant without the permission a request needs. */
const lacksPermission = (error: ZohoRejected): boolean => error.status === 403 || /SCOPE|NO_PERMISSION|PERMISSION_DENIED/.test(error.detail ?? '');

/** Why a run cannot go on whatever is tried again; null for a failure a later try may not meet. */
function failureOf(error: unknown): HubSpotImportFailure | null {
  if (error instanceof AppError) {
    if (error.code === 'INTEGRATION_NOT_CONNECTED' || error.code === 'INTEGRATION_RECONNECT_REQUIRED' || error.code === 'NOT_CONFIGURED') return 'not_connected';
    return null;
  }
  if (error instanceof ZohoRejected) return lacksPermission(error) ? 'permission' : 'unreachable';
  return null;
}

/** A gateway error as a route answers it. Never Zoho's words. */
function asRequestError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof ZohoRejected && lacksPermission(error)) return blocked('permission_missing');
  return new AppError('UPSTREAM_UNAVAILABLE', 'We could not reach Zoho CRM. Please try again in a moment.');
}

function blocked(block: HubSpotImportBlock): AppError {
  if (block === 'not_connected') return new AppError('INTEGRATION_NOT_CONNECTED', 'Zoho CRM is not connected.');
  if (block === 'needs_reconnect') return new AppError('INTEGRATION_RECONNECT_REQUIRED', 'Zoho CRM stopped accepting our access. Connect it again.');
  return new AppError('INTEGRATION_PERMISSION_MISSING', 'Connect Zoho CRM again to let Oraly read the views of your leads.');
}

async function blockOf(db: Db, workspaceId: string): Promise<HubSpotImportBlock | null> {
  const connection = await db.integrationConnection.findFirst({ where: { tenantId: workspaceId, provider: PROVIDER }, select: { status: true, scopes: true } });
  return zohoImportBlockOf({ connection });
}

/** A Zoho lead as we keep a person. The phone is the first of its numbers that is a real one. */
function personOf(lead: ZohoLead, country: string | null): ImportPerson {
  const phones = zohoLeadPhones(lead.fields);
  const phone = phones.map((p) => toLeadPhone(p, country)).find((p) => p !== null);
  return { phone: phone ?? (phones.length ? 'invalid' : 'none'), firstName: clip(lead.fields.First_Name), lastName: clip(lead.fields.Last_Name), email: importEmail(lead.fields.Email) };
}

import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma, withWorkspace } from '@portal/db';
import { BACKFILL_MAX_LEADS, BACKFILL_PER_MINUTE, BACKFILL_SAME_PERSON_GAP_MINUTES, type IntegrationBackfillBlock, type IntegrationBackfillResponse, type IntegrationBackfillStatus, integrationGate } from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';

/** The apps a backfill can send to, and how each is named to a person. */
const APPS = { hubspot: { name: 'HubSpot', automation: 'New lead to HubSpot contact' }, zoho: { name: 'Zoho CRM', automation: 'New lead to Zoho CRM lead' } } as const;
export type BackfillProvider = keyof typeof APPS;
type Db = Parameters<Parameters<typeof withWorkspace>[1]>[0];

/**
 * Leads from before the connection, sent when the owner asks (ADR 0055 addendum; Zoho since
 * ADR 0056). Nothing here talks to the other app: a request writes ordinary outbox rows under the workspace's "new lead"
 * automation, each due a little later than the last, and `IntegrationDeliveryService` sends
 * them as it sends any other row (match by email, then phone).
 *
 * Two leads of one person (a hand-off leaves both open) are due
 * `BACKFILL_SAME_PERSON_GAP_MINUTES` apart: the first makes the contact and the second reuses
 * its link, so the two are never looked for in the other app at the same moment.
 */
@Injectable()
export class HubSpotBackfillService {
  constructor(private readonly config: PlatformConfigService) {}

  async status(ctx: WorkspaceContext, provider: BackfillProvider = 'hubspot'): Promise<IntegrationBackfillStatus> {
    return withWorkspace(ctx, async (db) => {
      const eligible = await countEligible(db, ctx.workspaceId, provider);
      // Only rows a backfill wrote: a stage change waiting on a retry is not "sending earlier leads".
      const sending = await db.integrationDelivery.count({ where: { tenantId: ctx.workspaceId, provider, status: 'pending', dedupeKey: { contains: BACKFILL_MARK } } });
      const { block } = await blockOf(db, ctx.workspaceId, provider);
      return { eligible, sending, block, max: BACKFILL_MAX_LEADS, per_minute: BACKFILL_PER_MINUTE };
    });
  }

  /**
   * Queues up to `BACKFILL_MAX_LEADS`, oldest lead first. A lead already linked to a contact
   * or with a row waiting is left out, so a second request never repeats the first.
   */
  async start(ctx: WorkspaceContext, provider: BackfillProvider = 'hubspot'): Promise<IntegrationBackfillResponse> {
    const [limits, { flags }] = await Promise.all([this.config.leadLimitsFor(ctx.workspaceId), this.config.flagsFor(ctx.workspaceId)]);
    if (integrationGate('lead.created', flags) !== 'ok') throw new AppError('LEADS_DISABLED', 'Leads is not available for this workspace yet.');
    if (!limits.integrations) throw new AppError('INTEGRATION_NOT_IN_PLAN', 'Integrations are included from the Growth pack up. Buy a larger pack to use them.');

    return withWorkspace(ctx, async (db) => {
      // Two presses at once: the second waits here and finds the first one's rows.
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'integration-backfill:' + ctx.workspaceId}))`;
      const { block, automationId } = await blockOf(db, ctx.workspaceId, provider);
      if (block === 'not_connected') throw new AppError('INTEGRATION_NOT_CONNECTED', `${APPS[provider].name} is not connected.`);
      if (block === 'automation_off' || !automationId) throw new AppError('CONFLICT', `Switch on "${APPS[provider].automation}" first.`);

      const run = randomUUID();
      const queued = await db.$executeRaw`
        INSERT INTO integration_deliveries (tenant_id, provider, automation_id, event, lead_id, stage_history_id, dedupe_key, next_attempt_at)
        SELECT l.tenant_id, ${provider}, ${automationId}, 'lead.created', l.id, h.id,
               ${automationId} || ':' || l.id || ${BACKFILL_MARK} || ${run},
               CURRENT_TIMESTAMP
                 + ((row_number() OVER (ORDER BY l.created_at, l.id) - 1) / ${BACKFILL_PER_MINUTE}::int) * interval '1 minute'
                 + (row_number() OVER (PARTITION BY l.contact_id ORDER BY l.created_at, l.id) - 1) * ${BACKFILL_SAME_PERSON_GAP_MINUTES}::int * interval '1 minute'
        FROM leads l
        JOIN LATERAL (
          SELECT s.id FROM stage_history s
          WHERE s.lead_id = l.id AND s.decision::text <> 'skip'
          ORDER BY (s.to_stage_id = l.stage_id) DESC, s.created_at DESC, s.id DESC
          LIMIT 1
        ) h ON true
        WHERE ${ELIGIBLE(ctx.workspaceId, provider)}
        ORDER BY l.created_at, l.id
        LIMIT ${BACKFILL_MAX_LEADS}::int`;
      if (queued > 0) {
        await db.auditLog.create({
          data: {
            tenantId: ctx.workspaceId,
            actorUserId: ctx.userId,
            action: 'integration.backfill_started',
            targetType: 'integration',
            targetId: provider,
            ip: ctx.ip ?? null,
            metaJson: { provider, leads: queued, request_id: ctx.requestId ?? null },
          },
        });
      }
      return { queued, remaining: await countEligible(db, ctx.workspaceId, provider) };
    });
  }
}

/** In the `dedupe_key` of every row a backfill writes, and of no other row. */
const BACKFILL_MARK = ':backfill:';

/**
 * A lead a backfill would send: open or parked, not deleted or merged, no contact linked and
 * nothing of its own waiting to be sent. It has a stage row to send, the same one the insert
 * joins, so the count and the insert cannot disagree. Left out too: one that matched several
 * records (sending it again changes nothing until the business merges them there), and
 * one whose newest send the app refused as invalid (a 400: the same details are refused
 * again; a later event of the lead makes it eligible once more).
 */
const ELIGIBLE = (workspaceId: string, provider: BackfillProvider) => Prisma.sql`
  l.tenant_id = ${workspaceId}::uuid AND l.deleted_at IS NULL AND l.merged_into_id IS NULL
  AND l.status::text IN ('open', 'unreachable', 'bad_number')
  AND NOT EXISTS (SELECT 1 FROM integration_links k WHERE k.tenant_id = l.tenant_id AND k.provider = ${provider} AND k.lead_id = l.id)
  AND NOT EXISTS (SELECT 1 FROM integration_deliveries d WHERE d.lead_id = l.id AND d.provider = ${provider} AND d.status IN ('pending', 'ambiguous'))
  AND EXISTS (SELECT 1 FROM stage_history s WHERE s.lead_id = l.id AND s.decision::text <> 'skip')
  AND NOT EXISTS (
    SELECT 1 FROM integration_deliveries d
    WHERE d.lead_id = l.id AND d.provider = ${provider} AND d.status = 'failed' AND d.reason = 'rejected_400'
      AND NOT EXISTS (SELECT 1 FROM integration_deliveries n WHERE n.lead_id = l.id AND n.provider = ${provider} AND n.created_at > d.created_at))`;

async function countEligible(db: Db, workspaceId: string, provider: BackfillProvider): Promise<number> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM leads l WHERE ${ELIGIBLE(workspaceId, provider)}`;
  return Number(rows[0]?.n ?? 0);
}

/** What stops a backfill, and the automation its rows go under (the app's switched-on "new lead" one). */
async function blockOf(db: Db, workspaceId: string, provider: BackfillProvider): Promise<{ block: IntegrationBackfillBlock | null; automationId: string | null }> {
  const connection = await db.integrationConnection.findFirst({ where: { tenantId: workspaceId, provider }, select: { status: true } });
  if (connection?.status !== 'active') return { block: 'not_connected', automationId: null };
  const switched = await db.workspaceAutomation.findMany({
    where: { tenantId: workspaceId, enabled: true, automation: { active: true, event: 'lead.created' } },
    select: { automationId: true, automation: { select: { appName: true } } },
  });
  const automation = switched.find((row) => row.automation.appName.toLowerCase() === provider);
  return automation ? { block: null, automationId: automation.automationId } : { block: 'automation_off', automationId: null };
}

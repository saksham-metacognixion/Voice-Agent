import { Injectable } from '@nestjs/common';
import { Prisma, withWorkspace } from '@portal/db';
import {
  AUTOMATION_RECENT_DAYS,
  type AutomationFacts,
  type AutomationItem,
  type AutomationRecent,
  type AutomationsResponse,
  type DeliveryFailureKind,
  type IntegrationEvent,
  type SetAutomationRequest,
  automationId,
  automationStatusOf,
  deliveryFailureKindOf,
  integrationGate,
} from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';
import { HubSpotConnectionService } from './hubspot-connection.service';

type CatalogueRow = Prisma.IntegrationAutomationGetPayload<object>;
type ChoiceRow = Prisma.WorkspaceAutomationGetPayload<object>;

/**
 * The integrations catalogue: which automations exist, which a workspace has switched on, and
 * how each is doing (its app's connection and its recent sends). Nothing here talks to another
 * product; `IntegrationDeliveryService` sends.
 */
@Injectable()
export class AutomationsService {
  constructor(
    private readonly config: PlatformConfigService,
    private readonly hubspot: HubSpotConnectionService,
  ) {}

  async list(ctx: WorkspaceContext): Promise<AutomationsResponse> {
    const [limits, { flags }] = await Promise.all([
      this.config.leadLimitsFor(ctx.workspaceId),
      this.config.flagsFor(ctx.workspaceId),
    ]);
    const items = await withWorkspace(ctx, async (db) => {
      const catalogue = await db.integrationAutomation.findMany({
        where: { active: true },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
      });
      const choices = await db.workspaceAutomation.findMany({
        where: { tenantId: ctx.workspaceId },
      });
      const byId = new Map(choices.map((c) => [c.automationId, c]));
      const connections = new Map((await db.integrationConnection.findMany({ where: { tenantId: ctx.workspaceId }, select: { provider: true, status: true } })).map((c) => [c.provider, c.status]));
      const sends = await recentSends(db, ctx.workspaceId);
      // One the workspace's flags do not allow is listed only while it is on, so it can be stopped.
      return catalogue
        .map((row) => toItem(row, byId.get(row.id) ?? null, connectionOf(connections, row), sends.get(row.id)))
        .filter((item) => item.enabled || integrationGate(item.event, flags) === 'ok');
    });
    return {
      items,
      included_in_plan: limits.integrations === true,
      connect_available: this.hubspot.available,
    };
  }

  /**
   * Switching on needs a plan with integrations and the flags the automation's event asks for
   * (`integrationGate`: Leads for a lead event, integrations or Leads for a call event);
   * switching off never does, so an automation can always be stopped. Setting the state it already has changes nothing
   * and writes no audit row.
   */
  async set(
    ctx: WorkspaceContext,
    id: string,
    input: SetAutomationRequest,
  ): Promise<AutomationItem> {
    if (!automationId.safeParse(id).success) throw AppError.notFound('Automation');
    const [limits, { flags }] = input.enabled
      ? await Promise.all([
          this.config.leadLimitsFor(ctx.workspaceId),
          this.config.flagsFor(ctx.workspaceId),
        ])
      : [null, { flags: undefined }];
    return withWorkspace(ctx, async (db) => {
      const row = await db.integrationAutomation.findFirst({ where: { id, active: true } });
      if (!row) throw AppError.notFound('Automation');
      if (input.enabled) {
        const gate = integrationGate(row.event as IntegrationEvent, flags);
        if (gate === 'leads_off')
          throw new AppError('LEADS_DISABLED', 'Leads is not available for this workspace yet.');
        if (gate === 'integrations_off')
          throw new AppError(
            'INTEGRATIONS_DISABLED',
            'Integrations are not available for this workspace yet.',
          );
        if (!limits?.integrations) throw new AppError('INTEGRATION_NOT_IN_PLAN', 'Integrations are included from the Growth pack up. Buy a larger pack to use them.');
      }
      const now = new Date();
      // The insert is the claim: two requests at once make one row and one audit entry.
      const created = input.enabled
        ? await db.workspaceAutomation.createMany({
            data: [
              {
                tenantId: ctx.workspaceId,
                automationId: id,
                enabled: true,
                changedBy: ctx.userId,
                changedAt: now,
              },
            ],
            skipDuplicates: true,
          })
        : { count: 0 };
      const moved = created.count
        ? created
        : await db.workspaceAutomation.updateMany({
            where: { tenantId: ctx.workspaceId, automationId: id, enabled: !input.enabled },
            data: { enabled: input.enabled, changedBy: ctx.userId, changedAt: now },
          });
      if (moved.count) {
        await db.auditLog.create({
          data: {
            tenantId: ctx.workspaceId,
            actorUserId: ctx.userId,
            action: input.enabled ? 'automation.enabled' : 'automation.disabled',
            targetType: 'automation',
            targetId: id,
            ip: ctx.ip ?? null,
            metaJson: { name: row.name, app: row.appName, request_id: ctx.requestId ?? null },
          },
        });
      }
      const choice = await db.workspaceAutomation.findUnique({
        where: { tenantId_automationId: { tenantId: ctx.workspaceId, automationId: id } },
      });
      const connection = await db.integrationConnection.findFirst({ where: { tenantId: ctx.workspaceId, provider: row.appName.toLowerCase() }, select: { provider: true, status: true } });
      return toItem(row, choice, connection?.status === 'active' || connection?.status === 'needs_reconnect' ? connection.status : null, (await recentSends(db, ctx.workspaceId)).get(id));
    });
  }
}

type Db = Parameters<Parameters<typeof withWorkspace>[1]>[0];
type Connection = AutomationFacts['connection'];
interface Sends {
  recent: AutomationRecent;
  lastOutcome: AutomationFacts['lastOutcome'];
  /** Why the newest failed send of the last day failed, when that is a cause the customer is told. */
  lastFailure: DeliveryFailureKind | null;
}

const NO_SENDS: Sends = { recent: { sent: 0, ambiguous: 0, failed: 0, pending: 0 }, lastOutcome: null, lastFailure: null };

/** The state of the connection an automation's app would send over; the provider is the app's name in lower case. */
function connectionOf(connections: Map<string, string>, row: CatalogueRow): Connection {
  const status = connections.get(row.appName.toLowerCase());
  return status === 'active' || status === 'needs_reconnect' ? status : null;
}

/** Per automation: what was sent, matched several, failed or still waits over the last days, and how the newest send of the last day ended. */
async function recentSends(db: Db, workspaceId: string): Promise<Map<string, Sends>> {
  const now = Date.now();
  const since = new Date(now - AUTOMATION_RECENT_DAYS * 24 * 60 * 60_000);
  const groups = await db.integrationDelivery.groupBy({
    by: ['automationId', 'status'],
    where: { tenantId: workspaceId, OR: [{ status: 'pending' }, { settledAt: { gte: since } }] },
    _count: { _all: true },
    _max: { settledAt: true },
  });
  const out = new Map<string, Sends & { sentAt: number; failedAt: number }>();
  for (const group of groups) {
    const entry = out.get(group.automationId) ?? { recent: { ...NO_SENDS.recent }, lastOutcome: null, lastFailure: null, sentAt: 0, failedAt: 0 };
    if (group.status === 'sent' || group.status === 'ambiguous' || group.status === 'failed' || group.status === 'pending') entry.recent[group.status] = group._count._all;
    if (group.status === 'sent') entry.sentAt = group._max.settledAt?.getTime() ?? 0;
    if (group.status === 'failed') entry.failedAt = group._max.settledAt?.getTime() ?? 0;
    out.set(group.automationId, entry);
  }
  const dayAgo = now - 24 * 60 * 60_000;
  for (const entry of out.values()) {
    const newest = Math.max(entry.sentAt, entry.failedAt);
    entry.lastOutcome = newest < dayAgo ? null : entry.failedAt > entry.sentAt ? 'failed' : 'sent';
  }
  if ([...out.values()].some((entry) => entry.lastOutcome === 'failed')) {
    const failures = await db.integrationDelivery.findMany({
      where: { tenantId: workspaceId, status: 'failed', settledAt: { gte: new Date(dayAgo) } },
      orderBy: [{ settledAt: 'desc' }, { id: 'desc' }],
      distinct: ['automationId'],
      select: { automationId: true, reason: true, lastStatus: true, lastError: true },
    });
    for (const failure of failures) {
      const entry = out.get(failure.automationId);
      if (entry) entry.lastFailure = deliveryFailureKindOf(failure);
    }
  }
  return out;
}

function toItem(row: CatalogueRow, choice: ChoiceRow | null, connection: Connection, sends: Sends = NO_SENDS): AutomationItem {
  const enabled = choice?.enabled === true;
  const status = automationStatusOf({ enabled, connection, lastOutcome: sends.lastOutcome });
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    event: row.event as IntegrationEvent,
    app_name: row.appName,
    enabled,
    status,
    recent: sends.recent,
    last_failure: status === 'failing' ? sends.lastFailure : null,
    changed_at: choice?.changedAt.toISOString() ?? null,
  };
}

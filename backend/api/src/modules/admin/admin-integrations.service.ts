import { Injectable } from '@nestjs/common';
import { Prisma, adminDb } from '@portal/db';
import type { AdminCustomerIntegrations, AdminIntegrationDeliveriesQuery, AdminIntegrationDelivery, IntegrationEvent, IntegrationProvider, Page } from '@portal/schemas';
import { cursorArgs, toPage } from '../../common/pagination';
import { iso } from './admin.helpers';

type DeliveryRow = Prisma.IntegrationDeliveryGetPayload<object>;

/**
 * SA2 "Integrations" (ADR 0055): what a workspace connected, what it switched on, and how each
 * send to the other product went, with what a failed try met. Reads only, on `adminDb`. It
 * answers no token and nothing of the lead but its id.
 */
@Injectable()
export class AdminIntegrationsService {
  async overview(tenantId: string): Promise<AdminCustomerIntegrations> {
    const [connections, choices] = await Promise.all([
      adminDb.integrationConnection.findMany({ where: { tenantId }, orderBy: { provider: 'asc' } }),
      adminDb.workspaceAutomation.findMany({ where: { tenantId }, orderBy: { automationId: 'asc' } }),
    ]);
    const names = await this.catalogue(choices.map((c) => c.automationId));
    return {
      connections: connections.map((c) => ({
        provider: c.provider as IntegrationProvider,
        status: c.status === 'active' ? 'active' : 'needs_reconnect',
        account_id: c.accountId,
        account_name: c.accountName,
        connected_at: c.connectedAt.toISOString(),
      })),
      automations: choices.map((c) => ({
        id: c.automationId,
        name: names.get(c.automationId)?.name ?? c.automationId,
        app_name: names.get(c.automationId)?.appName ?? '',
        enabled: c.enabled,
        changed_at: c.changedAt.toISOString(),
      })),
    };
  }

  async deliveries(tenantId: string, query: AdminIntegrationDeliveriesQuery): Promise<Page<AdminIntegrationDelivery>> {
    const rows = await adminDb.integrationDelivery.findMany({
      where: { tenantId, ...(query.status ? { status: query.status } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...cursorArgs(query),
    });
    const page = toPage(rows, query);
    const names = await this.catalogue(page.items.map((r) => r.automationId));
    return { ...page, items: page.items.map((row) => toDelivery(row, names.get(row.automationId)?.name ?? null)) };
  }

  private async catalogue(ids: string[]): Promise<Map<string, { name: string; appName: string }>> {
    if (ids.length === 0) return new Map();
    const rows = await adminDb.integrationAutomation.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, name: true, appName: true } });
    return new Map(rows.map((r) => [r.id, r]));
  }
}

function toDelivery(row: DeliveryRow, automationName: string | null): AdminIntegrationDelivery {
  return {
    id: row.id,
    provider: row.provider as IntegrationProvider,
    automation_id: row.automationId,
    automation_name: automationName,
    event: row.event as IntegrationEvent,
    lead_id: row.leadId,
    status: row.status as AdminIntegrationDelivery['status'],
    reason: row.reason,
    attempts: row.attempts,
    next_attempt_at: row.status === 'pending' ? row.nextAttemptAt.toISOString() : null,
    external_id: row.externalId,
    created_at: row.createdAt.toISOString(),
    settled_at: iso(row.settledAt),
    last_step: row.lastStep,
    last_status: row.lastStatus,
    last_error: row.lastError,
    last_attempt_at: iso(row.lastAttemptAt),
  };
}

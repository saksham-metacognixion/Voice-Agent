import { Injectable } from '@nestjs/common';
import { adminDb } from '@portal/db';
import { CONNECTION_CHECK_FAILURES } from '@portal/schemas';
import { type OpsAlert, OpsAlertService } from '../alerts';
import { RedisCache, redisKeys } from '../redis';

/** Sends counted over this long. */
export const ALERT_WINDOW_MS = 24 * 60 * 60_000;
/** Sends in trouble in one workspace before anyone is told. */
export const ALERT_MIN_SENDS = 5;
/** A send still waiting after this many tries is in trouble, though it has not failed for good. */
export const ALERT_STUCK_ATTEMPTS = 3;
/** This many workspaces in trouble at once is the other product's problem, or ours: one alert, not one each. */
export const ALERT_PROVIDER_WORKSPACES = 3;
/** One alert per incident: nothing more about the same workspace (or provider) for this long. */
const QUIET_S = 24 * 60 * 60;

/** One workspace's sends in trouble, as the query counts them. */
export interface TroubledSends {
  tenant_id: string;
  provider: string;
  sends: number;
  failed: number;
  last_step: string | null;
  last_status: number | null;
  last_error: string | null;
}

/** A connection whose check has failed `CONNECTION_CHECK_FAILURES` times and has never passed. */
export interface TroubledCheck {
  tenantId: string;
  provider: string;
  checkAttempts: number;
  checkStep: string | null;
  checkStatus: number | null;
  checkError: string | null;
}

export interface IntegrationAlertTick {
  /** Workspaces with enough sends in trouble, or a connection whose check keeps failing. */
  troubled: number;
  alerted: number;
}

/** An alert to raise, and the incident it belongs to: a second alert of the same incident is not sent. */
export interface PlannedAlert {
  /** The `scope` of `redisKeys.integrationAlert`. */
  scope: string;
  provider: string;
  alert: Omit<OpsAlert, 'at'>;
}

/**
 * Which alerts the trouble found calls for. Several workspaces in trouble on one provider are
 * one critical alert about the provider and none about each workspace. `sends` is expected
 * worst first. The fields are counts, ids and the machine words a failed try recorded:
 * nothing of a lead.
 */
export function alertsFor(sends: TroubledSends[], checks: TroubledCheck[]): PlannedAlert[] {
  const planned: PlannedAlert[] = [];
  const providers = new Map<string, TroubledSends[]>();
  for (const row of sends) providers.set(row.provider, [...(providers.get(row.provider) ?? []), row]);
  for (const [provider, rows] of providers) {
    const worst = rows[0];
    if (rows.length >= ALERT_PROVIDER_WORKSPACES && worst) {
      planned.push({
        scope: 'all',
        provider,
        alert: {
          kind: 'integration_provider_failing',
          severity: 'critical',
          title: `Sends to ${provider} are failing in ${rows.length} workspaces`,
          fields: { provider, workspaces: rows.length, sends: rows.reduce((sum, r) => sum + r.sends, 0), last_step: worst.last_step, last_status: worst.last_status, last_error: worst.last_error },
        },
      });
      continue;
    }
    for (const row of rows) {
      planned.push({
        scope: row.tenant_id,
        provider,
        alert: {
          kind: 'integration_deliveries_failing',
          severity: 'warning',
          title: `Sends to ${provider} keep failing for one workspace`,
          fields: { tenant_id: row.tenant_id, provider, sends: row.sends, failed: row.failed, waiting: row.sends - row.failed, last_step: row.last_step, last_status: row.last_status, last_error: row.last_error },
        },
      });
    }
  }
  for (const row of checks) {
    planned.push({
      scope: `check:${row.tenantId}`,
      provider: row.provider,
      alert: {
        kind: 'integration_check_failing',
        severity: 'warning',
        title: `A connection to ${row.provider} has not passed its check`,
        fields: { tenant_id: row.tenantId, provider: row.provider, checks: row.checkAttempts, last_step: row.checkStep, last_status: row.checkStatus, last_error: row.checkError },
      },
    });
  }
  return planned;
}

/**
 * Tells operations when sends to another product keep failing (ADR 0055 addendum). A send is
 * in trouble when it failed for good in the last day, or has been tried
 * `ALERT_STUCK_ATTEMPTS` times and still waits; a send that only grew too old while the
 * owner had not reconnected is the owner's and is not counted. One alert per incident a day.
 */
@Injectable()
export class IntegrationAlertsService {
  constructor(
    private readonly alerts: OpsAlertService,
    private readonly cache: RedisCache,
  ) {}

  async evaluate(now = new Date()): Promise<IntegrationAlertTick> {
    const { sends, checks } = await this.troubled(now);
    let alerted = 0;
    for (const planned of alertsFor(sends, checks)) {
      // Redis silent reads as "already told": an alert every minute would be worse than one missed.
      if (!(await this.cache.acquireLock(redisKeys.integrationAlert(planned.provider, planned.scope), now.toISOString(), QUIET_S))) continue;
      await this.alerts.send({ ...planned.alert, at: now });
      alerted += 1;
    }
    return { troubled: sends.length + checks.length, alerted };
  }

  /** Across workspaces, worst first. */
  async troubled(now = new Date()): Promise<{ sends: TroubledSends[]; checks: TroubledCheck[] }> {
    const since = new Date(now.getTime() - ALERT_WINDOW_MS);
    const sends = await adminDb.$queryRaw<TroubledSends[]>`
      SELECT tenant_id::text AS tenant_id, provider,
             count(*)::int AS sends,
             (count(*) FILTER (WHERE status = 'failed'))::int AS failed,
             (array_agg(last_step ORDER BY last_attempt_at DESC NULLS LAST))[1] AS last_step,
             (array_agg(last_status ORDER BY last_attempt_at DESC NULLS LAST))[1] AS last_status,
             (array_agg(last_error ORDER BY last_attempt_at DESC NULLS LAST))[1] AS last_error
      FROM integration_deliveries
      WHERE (status = 'failed' AND settled_at >= ${since} AND reason IS DISTINCT FROM 'expired')
         OR (status = 'pending' AND attempts >= ${ALERT_STUCK_ATTEMPTS}::int)
      GROUP BY tenant_id, provider
      HAVING count(*) >= ${ALERT_MIN_SENDS}::int
      ORDER BY count(*) DESC, tenant_id`;
    const checks = await adminDb.integrationConnection.findMany({
      where: { status: 'active', verifiedAt: null, checkAttempts: { gte: CONNECTION_CHECK_FAILURES } },
      select: { tenantId: true, provider: true, checkAttempts: true, checkStep: true, checkStatus: true, checkError: true },
    });
    return { sends, checks };
  }
}

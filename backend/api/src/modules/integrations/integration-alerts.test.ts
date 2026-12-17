import { describe, expect, it, vi } from 'vitest';
import type { OpsAlertService } from '../alerts';
import type { RedisCache } from '../redis';
import { ALERT_PROVIDER_WORKSPACES, IntegrationAlertsService, type TroubledCheck, type TroubledSends, alertsFor } from './integration-alerts.service';

const sends = (tenant: string, over: Partial<TroubledSends> = {}): TroubledSends => ({ tenant_id: tenant, provider: 'hubspot', sends: 6, failed: 4, last_step: 'create', last_status: 502, last_error: 'timeout', ...over });
const check = (tenant: string): TroubledCheck => ({ tenantId: tenant, provider: 'hubspot', checkAttempts: 3, checkStep: 'search', checkStatus: 403, checkError: 'MISSING_SCOPES' });

describe('alertsFor', () => {
  it('plans nothing when nothing is in trouble', () => {
    expect(alertsFor([], [])).toEqual([]);
  });

  it('plans one warning per workspace, with counts and the last failed try', () => {
    const [a, b] = alertsFor([sends('ws-a'), sends('ws-b', { sends: 5, failed: 5 })], []);
    expect(a).toMatchObject({ scope: 'ws-a', provider: 'hubspot', alert: { kind: 'integration_deliveries_failing', severity: 'warning' } });
    expect(a!.alert.fields).toEqual({ tenant_id: 'ws-a', provider: 'hubspot', sends: 6, failed: 4, waiting: 2, last_step: 'create', last_status: 502, last_error: 'timeout' });
    expect(b!.alert.fields).toMatchObject({ tenant_id: 'ws-b', waiting: 0 });
  });

  it('plans one critical alert about the provider when several workspaces are in trouble, and none about each', () => {
    const rows = Array.from({ length: ALERT_PROVIDER_WORKSPACES }, (_, i) => sends(`ws-${i}`));
    const planned = alertsFor(rows, []);
    expect(planned).toHaveLength(1);
    expect(planned[0]).toMatchObject({ scope: 'all', alert: { kind: 'integration_provider_failing', severity: 'critical' } });
    expect(planned[0]!.alert.fields).toMatchObject({ workspaces: ALERT_PROVIDER_WORKSPACES, sends: 6 * ALERT_PROVIDER_WORKSPACES });
    expect(planned[0]!.alert.fields).not.toHaveProperty('tenant_id');
  });

  it('plans a warning for a connection whose check keeps failing, apart from the sends', () => {
    const planned = alertsFor([sends('ws-a')], [check('ws-a')]);
    expect(planned.map((p) => [p.scope, p.alert.kind])).toEqual([
      ['ws-a', 'integration_deliveries_failing'],
      ['check:ws-a', 'integration_check_failing'],
    ]);
    expect(planned[1]!.alert.fields).toEqual({ tenant_id: 'ws-a', provider: 'hubspot', checks: 3, last_step: 'search', last_status: 403, last_error: 'MISSING_SCOPES' });
  });
});

describe('IntegrationAlertsService.evaluate', () => {
  function service(first: boolean) {
    const send = vi.fn(async () => []);
    const acquireLock = vi.fn(async () => first);
    const made = new IntegrationAlertsService({ send } as unknown as OpsAlertService, { acquireLock } as unknown as RedisCache);
    vi.spyOn(made, 'troubled').mockResolvedValue({ sends: [sends('ws-a')], checks: [check('ws-b')] });
    return { made, send, acquireLock };
  }

  it('sends each alert once per incident, keyed by provider and scope', async () => {
    const { made, send, acquireLock } = service(true);
    expect(await made.evaluate(new Date('2026-12-15T10:00:00Z'))).toEqual({ troubled: 2, alerted: 2 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(acquireLock.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['alert:integration:hubspot:ws-a', 'alert:integration:hubspot:check:ws-b']);
  });

  it('sends nothing while the incident is already open, or Redis does not answer', async () => {
    const { made, send } = service(false);
    expect(await made.evaluate()).toEqual({ troubled: 2, alerted: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});

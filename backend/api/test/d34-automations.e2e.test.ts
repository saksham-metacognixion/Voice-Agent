import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AutomationItem, AutomationsResponse, PlanTier } from '@portal/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import {
  type D5Harness,
  type TestWorkspace,
  addMember,
  createWorkspace,
  startD5Harness,
} from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';

/*
 * The Oraly-managed automation catalogue (Settings → Integrations): the list every workspace
 * reads, the switch (owner and admin, plan and flags to turn on: Leads for a lead automation,
 * integrations or Leads for a call automation; never refused to turn
 * off, audited once per change) and isolation between workspaces.
 *
 * Needs Postgres, Redis and the seed (the catalogue rows come from `pnpm db:seed`).
 */

const HUBSPOT = 'lead_created_hubspot_contact';
const ZOHO = 'lead_created_zoho_lead';
// The catalogue ships no call automation, so the call-event rules are checked on two rows of the test's own.
const CALL_DONE = `test_call_completed_${Date.now()}`;
const CALL_MISSED = `test_call_missed_${Date.now()}`;

let h: D5Harness;
let app: NestFastifyApplication;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  await adminDb.integrationAutomation.createMany({
    data: [
      { id: CALL_DONE, name: 'Completed call', description: 'Test.', event: 'call.completed', appName: 'Test app', position: 900 },
      { id: CALL_MISSED, name: 'Missed call', description: 'Test.', event: 'call.missed', appName: 'Test app', position: 901 },
    ],
  });
});

afterAll(async () => {
  const ids = [CALL_DONE, CALL_MISSED];
  await adminDb.workspaceAutomation.deleteMany({ where: { automationId: { in: ids } } });
  await adminDb.integrationAutomation.deleteMany({ where: { id: { in: ids } } });
  await h?.stop();
  await adminDb.$disconnect();
});

async function workspace(
  label: string,
  opts: { leads?: boolean; integrations?: boolean; planTier?: PlanTier } = {},
): Promise<TestWorkspace> {
  const ws = await createWorkspace(label);
  await adminDb.tenant.update({
    where: { id: ws.workspaceId },
    data: { planTier: opts.planTier ?? 'growth' },
  });
  if (opts.leads !== false || opts.integrations) {
    await adminDb.tenantOverride.create({
      data: {
        tenantId: ws.workspaceId,
        flagsJson: { leads: opts.leads !== false, integrations: opts.integrations === true },
      },
    });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
  }
  return ws;
}

const as = (ws: TestWorkspace, sub = ws.sub) => auth(sub, ws.workspaceId);

async function list(ws: TestWorkspace): Promise<AutomationsResponse> {
  const res = await call('GET', '/automations', await as(ws));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as unknown as AutomationsResponse;
}

async function set(ws: TestWorkspace, id: string, enabled: boolean, sub = ws.sub) {
  return call('PUT', `/automations/${id}`, await as(ws, sub), { enabled });
}

const auditCount = (ws: TestWorkspace, action: string) =>
  adminDb.auditLog.count({ where: { tenantId: ws.workspaceId, action } });

describe('the automation catalogue (Settings → Integrations)', () => {
  it('lists the seeded automations in order, all off, with no connect flow', async () => {
    const ws = await workspace('automations-list');
    const body = await list(ws);
    expect(body.included_in_plan).toBe(true);
    expect(body.connect_available).toBe(false);
    const ids = body.items.map((i) => i.id);
    expect(ids.indexOf(HUBSPOT)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(HUBSPOT)).toBeLessThan(ids.indexOf(ZOHO));
    const hubspot = body.items.find((i) => i.id === HUBSPOT)!;
    expect(hubspot).toMatchObject({
      app_name: 'HubSpot',
      event: 'lead.created',
      enabled: false,
      status: 'off',
      changed_at: null,
    });
    expect(JSON.stringify(body)).not.toContain('CLIAPI');
  });

  it('an automation staff switched off in the catalogue is not listed and cannot be turned on', async () => {
    const ws = await workspace('automations-inactive');
    const id = `test_inactive_${Date.now()}`;
    await adminDb.integrationAutomation.create({
      data: {
        id,
        name: 'Retired',
        description: 'Retired.',
        event: 'lead.created',
        appName: 'X',
        active: false,
      },
    });
    expect((await list(ws)).items.some((i) => i.id === id)).toBe(false);
    expect((await set(ws, id, true)).status).toBe(404);
    await adminDb.integrationAutomation.delete({ where: { id } });
  });
});

describe('the switch', () => {
  it('turns on once, reads not_running, and writes one audit row however often it is repeated', async () => {
    const ws = await workspace('automations-on');
    const first = await set(ws, HUBSPOT, true);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ id: HUBSPOT, enabled: true, status: 'not_running' });
    const changedAt = (first.body as unknown as AutomationItem).changed_at;
    expect(changedAt).not.toBeNull();

    const again = await set(ws, HUBSPOT, true);
    expect((again.body as unknown as AutomationItem).changed_at).toBe(changedAt);
    expect(await auditCount(ws, 'automation.enabled')).toBe(1);

    const listed = (await list(ws)).items;
    expect(listed.find((i) => i.id === HUBSPOT)!.enabled).toBe(true);
    expect(listed.find((i) => i.id === ZOHO)!.enabled).toBe(false);
  });

  it('two requests at once make one row and one audit entry', async () => {
    const ws = await workspace('automations-race');
    const results = await Promise.all([
      set(ws, ZOHO, true),
      set(ws, ZOHO, true),
      set(ws, ZOHO, true),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(
      await adminDb.workspaceAutomation.count({
        where: { tenantId: ws.workspaceId, automationId: ZOHO },
      }),
    ).toBe(1);
    expect(await auditCount(ws, 'automation.enabled')).toBe(1);
  });

  it('turns off and on again, auditing each change; off for one never switched on writes nothing', async () => {
    const ws = await workspace('automations-off');
    const never = await set(ws, ZOHO, false);
    expect(never.body).toMatchObject({ enabled: false, status: 'off', changed_at: null });
    expect(await adminDb.workspaceAutomation.count({ where: { tenantId: ws.workspaceId } })).toBe(
      0,
    );

    await set(ws, HUBSPOT, true);
    const off = await set(ws, HUBSPOT, false);
    expect(off.body).toMatchObject({ enabled: false, status: 'off' });
    await set(ws, HUBSPOT, true);
    expect(await auditCount(ws, 'automation.enabled')).toBe(2);
    expect(await auditCount(ws, 'automation.disabled')).toBe(1);
    const row = await adminDb.auditLog.findFirst({
      where: { tenantId: ws.workspaceId, action: 'automation.disabled' },
    });
    expect(row).toMatchObject({ targetType: 'automation', targetId: HUBSPOT });
    expect(row!.metaJson).toMatchObject({ name: 'New lead to HubSpot contact', app: 'HubSpot' });
  });

  it('refuses to turn on without the plan or the Leads flag, and still turns off', async () => {
    const small = await workspace('automations-starter', { planTier: 'starter' });
    expect((await list(small)).included_in_plan).toBe(false);
    const refused = await set(small, HUBSPOT, true);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('INTEGRATION_NOT_IN_PLAN');

    const flagOff = await workspace('automations-noflag', { leads: false });
    const disabled = await set(flagOff, HUBSPOT, true);
    expect(disabled.status).toBe(403);
    expect(disabled.body.code).toBe('LEADS_DISABLED');

    // A workspace that switched one on and then moved to a smaller plan can still stop it.
    const ws = await workspace('automations-downgrade');
    await set(ws, HUBSPOT, true);
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { planTier: 'starter' } });
    const off = await set(ws, HUBSPOT, false);
    expect(off.status).toBe(200);
    expect(off.body.enabled).toBe(false);
  });

  it('with integrations on and Leads off, call automations are listed and switch on; lead ones are not', async () => {
    const ws = await workspace('automations-calls-only', { leads: false, integrations: true });
    const ids = (await list(ws)).items.map((i) => i.id);
    expect(ids).toEqual(expect.arrayContaining([CALL_DONE, CALL_MISSED]));
    expect(ids).not.toContain(HUBSPOT);
    expect(ids).not.toContain(ZOHO);

    const on = await set(ws, CALL_MISSED, true);
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body).toMatchObject({ event: 'call.missed', enabled: true, status: 'not_running' });
    const lead = await set(ws, HUBSPOT, true);
    expect(lead.status).toBe(403);
    expect(lead.body.code).toBe('LEADS_DISABLED');

    const neither = await workspace('automations-neither', { leads: false });
    expect((await list(neither)).items).toEqual([]);
    const refused = await set(neither, CALL_DONE, true);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('INTEGRATIONS_DISABLED');
  });

  it('a lead automation left on when Leads is switched off stays listed, and can be stopped', async () => {
    const ws = await workspace('automations-leads-later-off');
    await set(ws, HUBSPOT, true);
    await adminDb.tenantOverride.update({
      where: { tenantId: ws.workspaceId },
      data: { flagsJson: { leads: false, integrations: true } },
    });
    await app.get(PlatformConfigService).invalidateWorkspace(ws.workspaceId);
    const ids = (await list(ws)).items.map((i) => i.id);
    expect(ids).toContain(HUBSPOT);
    expect(ids).not.toContain(ZOHO);
    expect((await set(ws, HUBSPOT, false)).status).toBe(200);
    expect((await list(ws)).items.map((i) => i.id)).not.toContain(HUBSPOT);
  });

  it('is owner and admin only, and validates the id and the body', async () => {
    const ws = await workspace('automations-roles');
    const editor = await addMember(ws.workspaceId, 'automations-editor', 'editor');
    expect((await call('GET', '/automations', await as(ws, editor.sub))).status).toBe(403);
    expect((await set(ws, HUBSPOT, true, editor.sub)).status).toBe(403);
    const admin = await addMember(ws.workspaceId, 'automations-admin', 'admin');
    expect((await set(ws, HUBSPOT, true, admin.sub)).status).toBe(200);

    expect((await set(ws, 'no_such_automation', true)).status).toBe(404);
    expect((await set(ws, 'Not%20An%20Id', true)).status).toBe(404);
    expect(
      (await call('PUT', `/automations/${HUBSPOT}`, await as(ws), { enabled: 'yes' })).status,
    ).toBe(422);
  });

  it('one workspace switching an automation on changes nothing for another', async () => {
    const a = await workspace('automations-iso-a');
    const b = await workspace('automations-iso-b');
    await set(a, HUBSPOT, true);
    expect((await list(b)).items.find((i) => i.id === HUBSPOT)!.enabled).toBe(false);
    expect(await adminDb.workspaceAutomation.count({ where: { tenantId: b.workspaceId } })).toBe(0);
  });
});

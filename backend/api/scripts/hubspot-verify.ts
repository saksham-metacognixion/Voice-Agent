/* eslint-disable no-console */
/**
 * ADR 0055 against HubSpot itself, on a dev box: one lead with only a phone number (no name,
 * no email) sent to the workspace's connected account through the same
 * `IntegrationDeliveryService.sendForLead` the worker calls.
 *
 *   pnpm --filter @portal/api verify:hubspot [--workspace <tenant id>] [--keep]
 *
 * It creates the lead, sends its delivery row and prints what the row says: the status, and
 * for a failed try the request, the HTTP status and HubSpot's error category. Then it asks
 * HubSpot for the contact by phone number, the way the next send would.
 *
 * The lead is deleted and the HubSpot contact archived afterwards, unless `--keep`.
 * Needs the workspace connected (Settings → Integrations) with "new lead" switched on.
 *
 * Refuses to run outside APP_ENV=dev. Prints no token.
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { adminDb, disconnect } from '@portal/db';
import { AppModule } from '../src/app.module';
import { isDevEnv } from '../src/common/env';
import { HubSpotConnectionService, HubSpotGateway, IntegrationDeliveryService } from '../src/modules/integrations';
import { contactLookup, dncProperties } from '../src/modules/integrations/hubspot-contact';
import { LeadsService } from '../src/modules/leads/leads.service';

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  (${detail})` : ''}`);
}

async function main() {
  if (!isDevEnv()) throw new Error('verify:hubspot runs on a dev box only (APP_ENV=dev).');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['warn', 'error'] });
  const leads = app.get(LeadsService);
  const deliveries = app.get(IntegrationDeliveryService);
  const connections = app.get(HubSpotConnectionService);
  const hubspot = app.get(HubSpotGateway);
  let leadId: string | null = null;
  let contactId: string | null = null;
  let workspaceId: string | null = null;

  try {
    const connection = await adminDb.integrationConnection.findFirst({
      // The e2e fixtures leave connections to accounts that do not exist; theirs are named `*.example`.
      where: { provider: 'hubspot', status: 'active', ...(arg('--workspace') ? { tenantId: arg('--workspace') } : { NOT: { accountName: { endsWith: '.example' } } }) },
      orderBy: { connectedAt: 'desc' },
    });
    if (!connection) throw new Error('No workspace with an active HubSpot connection. Connect one in Settings → Integrations.');
    workspaceId = connection.tenantId;
    const owner = await adminDb.membership.findFirst({ where: { tenantId: workspaceId, role: 'owner' }, select: { userId: true } });
    if (!owner) throw new Error('The workspace has no owner.');
    console.log(`workspace ${workspaceId}, HubSpot account ${connection.accountId}`);

    // A fictional number (555-01xx), different on each run so an earlier lead is not in the way.
    const phone = `+1416555${String(100 + Math.floor(Math.random() * 100)).padStart(4, '0')}`;
    const lead = await leads.create({ userId: owner.userId, workspaceId, role: 'owner' }, { phone, consent_source: 'none' });
    leadId = lead.id;
    const row = () => adminDb.integrationDelivery.findFirst({ where: { tenantId: workspaceId!, leadId: leadId! }, orderBy: { createdAt: 'asc' } });
    const queued = Boolean(await row());
    check('the new lead wrote a delivery row', queued, queued ? '' : 'is "Create a HubSpot contact for a new lead" switched on?');

    const outcome = await deliveries.sendForLead(workspaceId, leadId);
    const sent = await row();
    console.log(`  outcome ${JSON.stringify(outcome)}`);
    console.log(`  row     status=${sent?.status} reason=${sent?.reason ?? '-'} attempts=${sent?.attempts} last_step=${sent?.lastStep ?? '-'} last_status=${sent?.lastStatus ?? '-'} last_error=${sent?.lastError ?? '-'}`);
    check('a lead with only a phone number became a HubSpot contact', sent?.status === 'sent', sent?.status === 'sent' ? `contact ${sent.externalId}` : 'see the row above');
    contactId = sent?.externalId ?? null;

    if (contactId) {
      const { accessToken } = await connections.accessFor(workspaceId);
      const lookup = contactLookup({ firstName: null, lastName: null, email: null, phoneE164: phone })!;
      // HubSpot's search lags its writes by a few seconds.
      let found: string[] = [];
      for (let i = 0; i < 6 && !found.includes(contactId); i += 1) {
        await new Promise((r) => setTimeout(r, 5_000));
        found = (await hubspot.findContacts(accessToken, lookup)).map((c) => c.id);
      }
      check('the contact is found again by its phone number alone', found.length === 1 && found[0] === contactId, `${found.length} match(es)`);

      // The do-not-call mark, as HubSpot itself takes it: the field is created, then written and read back.
      await hubspot.ensureContactProperties(accessToken);
      const marked = await hubspot.updateContact(accessToken, contactId, dncProperties(true));
      const read = await fetch(`https://api.hubapi.com/crm/v3/objects/contacts/${contactId}?properties=oraly_do_not_call`, { headers: { authorization: `Bearer ${accessToken}` } });
      const value = read.ok ? ((await read.json()) as { properties?: Record<string, string | null> }).properties?.oraly_do_not_call : null;
      check('HubSpot took the do-not-call field and its value', marked === 'updated' && value === 'true', `update ${marked}, read back ${String(value)} (HTTP ${read.status})`);
    }
  } finally {
    if (!process.argv.includes('--keep') && workspaceId) {
      if (contactId) {
        const { accessToken } = await connections.accessFor(workspaceId);
        const res = await fetch(`https://api.hubapi.com/crm/v3/objects/contacts/${contactId}`, { method: 'DELETE', headers: { authorization: `Bearer ${accessToken}` } });
        console.log(`  the test contact was archived in HubSpot: HTTP ${res.status}`);
      }
      if (leadId) {
        const owner = await adminDb.membership.findFirst({ where: { tenantId: workspaceId, role: 'owner' }, select: { userId: true } });
        if (owner) await leads.remove({ userId: owner.userId, workspaceId, role: 'owner' }, leadId);
        console.log('  the test lead was deleted');
      }
    }
    await app.close();
    await disconnect();
  }
  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

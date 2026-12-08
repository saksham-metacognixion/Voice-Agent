/* eslint-disable no-console */
/**
 * Dev only: put one workspace on a plan tier, so the Leads plan limits (CRM §5.10, §11) can
 * be tried from Postman without buying a pack. A new workspace is on `trial`: one funnel.
 *
 *   pnpm --filter @portal/api leads:plan <workspace_id> growth
 *
 * Writes `tenants.plan_tier` and nothing else. The Leads limits read the tier on every
 * request, so they change at once; the concurrency and knowledge caps are the tenant row's
 * own columns and stay as they were.
 */
import { adminDb, disconnect } from '@portal/db';
import { DEFAULT_LEAD_LIMITS, planTier, uuid } from '@portal/schemas';
import { isDevEnv } from '../src/common/env';

async function main(): Promise<void> {
  if (!isDevEnv()) throw new Error(`This script only runs with APP_ENV=dev (got ${process.env.APP_ENV ?? 'unset'}).`);
  const [workspaceId, tier] = process.argv.slice(2);
  const plan = planTier.safeParse(tier);
  if (!workspaceId || !uuid.safeParse(workspaceId).success || !plan.success) {
    throw new Error(`Usage: leads:plan <workspace_id> ${planTier.options.join('|')}`);
  }
  const tenant = await adminDb.tenant.findUnique({ where: { id: workspaceId }, select: { name: true, planTier: true } });
  if (!tenant) throw new Error(`No workspace ${workspaceId}.`);

  await adminDb.tenant.update({ where: { id: workspaceId }, data: { planTier: plan.data } });
  await disconnect();
  const limits = DEFAULT_LEAD_LIMITS[plan.data];
  console.log(`"${tenant.name}" (${workspaceId}) is on ${plan.data} (was ${tenant.planTier}).`);
  console.log(`Unless the published pricing says otherwise: ${limits.max_funnels} funnels, ${limits.max_stages_per_funnel} stages and ${limits.max_capture_fields_per_funnel} fields a funnel, ${limits.max_leads} leads.`);
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error);
  await disconnect().catch(() => undefined);
  process.exit(1);
});

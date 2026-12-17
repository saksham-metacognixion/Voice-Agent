/* eslint-disable no-console */
/**
 * Dev only: switch the `leads` feature flag on or off for one workspace, so the funnel
 * routes can be tried from Postman before the staff console is in the picture.
 *
 *   pnpm --filter @portal/api leads:flag <workspace_id> on
 *   pnpm --filter @portal/api leads:flag <workspace_id> off
 *   pnpm --filter @portal/api leads:flag <workspace_id> on leads_auto_apply
 *
 * The optional third word names the flag: `leads` (the module, the default),
 * `leads_auto_apply` (a call's stage decision moves the lead without a person, ADR 0053 §16) or
 * `integrations` (Settings → Integrations and call automations without Leads).
 *
 * Writes the workspace's `tenant_overrides.flags_json` (other flags kept) and drops its
 * cached `GET /flags` answer, so the change is read by the next request.
 */
import { type Prisma, adminDb, disconnect } from '@portal/db';
import { uuid } from '@portal/schemas';
import { isDevEnv } from '../src/common/env';
import { closeRedis, createRedisClient, redisKeys, waitForRedis } from '../src/modules/redis';

async function main(): Promise<void> {
  if (!isDevEnv()) throw new Error(`This script only runs with APP_ENV=dev (got ${process.env.APP_ENV ?? 'unset'}).`);
  const [workspaceId, state, flag = 'leads'] = process.argv.slice(2);
  if (!workspaceId || !uuid.safeParse(workspaceId).success || (state !== 'on' && state !== 'off') || !['leads', 'leads_auto_apply', 'leads_consent_suggestions', 'integrations'].includes(flag)) {
    throw new Error('Usage: leads:flag <workspace_id> on|off [leads|leads_auto_apply|leads_consent_suggestions|integrations]');
  }
  const tenant = await adminDb.tenant.findUnique({ where: { id: workspaceId }, select: { name: true } });
  if (!tenant) throw new Error(`No workspace ${workspaceId}.`);

  const existing = await adminDb.tenantOverride.findUnique({ where: { tenantId: workspaceId }, select: { flagsJson: true } });
  const current = existing?.flagsJson && typeof existing.flagsJson === 'object' && !Array.isArray(existing.flagsJson) ? (existing.flagsJson as Record<string, unknown>) : {};
  const flagsJson = { ...current, [flag]: state === 'on' } as Prisma.InputJsonValue;
  await adminDb.tenantOverride.upsert({ where: { tenantId: workspaceId }, create: { tenantId: workspaceId, flagsJson }, update: { flagsJson } });

  const redis = createRedisClient(process.env.REDIS_URL);
  await waitForRedis(redis);
  await redis.del(redisKeys.flagsWorkspace(workspaceId));
  await closeRedis(redis);
  await disconnect();
  console.log(`${flag} is ${state} for "${tenant.name}" (${workspaceId}).`);
}

main().catch(async (error) => {
  console.error(error instanceof Error ? error.message : error);
  await disconnect().catch(() => undefined);
  process.exit(1);
});

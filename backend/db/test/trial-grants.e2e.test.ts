import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminDb, appDb, asWorkspace, ownerDb } from './fixtures.js';

/**
 * `trial_grants` (ADR 0057): what the database holds whatever the service does. One grant
 * per person per programme, never rewritten or deleted (not even by the owner role), never
 * visible to the customer role, and a grant keeps its person and its workspace alive.
 */

const DENIED = /permission denied|append_only_violation/i;

let userId: string;
let tenantId: string;
let grantId: string;

beforeAll(async () => {
  const suffix = randomUUID().slice(0, 8);
  const user = await ownerDb.user.create({ data: { authProviderId: `auth0|trial-${suffix}`, email: `trial-${suffix}@example.test` } });
  const tenant = await ownerDb.tenant.create({ data: { name: `Trial ${suffix}`, country: 'CA' } });
  await ownerDb.membership.create({ data: { tenantId: tenant.id, userId: user.id, role: 'owner' } });
  userId = user.id;
  tenantId = tenant.id;
  grantId = (await adminDb.trialGrant.create({ data: { userId, tenantId, credits: 20, source: 'workspace_created' } })).id;
});

afterAll(async () => {
  await Promise.all([ownerDb.$disconnect(), appDb.$disconnect(), adminDb.$disconnect()]);
});

describe('trial_grants', () => {
  it('holds one grant per person per programme', async () => {
    const other = await ownerDb.tenant.create({ data: { name: `Trial other ${randomUUID().slice(0, 6)}`, country: 'CA' } });
    await expect(adminDb.trialGrant.create({ data: { userId, tenantId: other.id, credits: 20, source: 'workspace_created' } })).rejects.toThrow(
      /Unique constraint|trial_grants_user_program_key/,
    );
    const inserted = await adminDb.$queryRaw<{ id: string }[]>`
      INSERT INTO trial_grants (user_id, program, tenant_id, credits, source)
      VALUES (${userId}::uuid, 'signup', ${other.id}::uuid, 20, 'workspace_created')
      ON CONFLICT (user_id, program) DO NOTHING RETURNING id`;
    expect(inserted).toEqual([]);
  });

  it('is never updated or deleted, by the admin role or the owner role', async () => {
    for (const db of [adminDb, ownerDb]) {
      await expect(db.$executeRaw`UPDATE trial_grants SET credits = 0 WHERE id = ${grantId}::uuid`).rejects.toThrow(DENIED);
      await expect(db.$executeRaw`DELETE FROM trial_grants WHERE id = ${grantId}::uuid`).rejects.toThrow(DENIED);
    }
    expect((await ownerDb.trialGrant.findUniqueOrThrow({ where: { id: grantId } })).credits.toNumber()).toBe(20);
  });

  it('is invisible to the customer role and cannot be written by it', async () => {
    await expect(asWorkspace(tenantId, (db) => db.$queryRaw<unknown[]>`SELECT id FROM trial_grants`)).rejects.toThrow(DENIED);
    await expect(
      appDb.$executeRaw`INSERT INTO trial_grants (user_id, tenant_id, credits, source) VALUES (${userId}::uuid, ${tenantId}::uuid, 20, 'backfill')`,
    ).rejects.toThrow(DENIED);
  });

  it('keeps its person and its workspace: neither can be deleted while the grant exists', async () => {
    await expect(ownerDb.user.delete({ where: { id: userId } })).rejects.toThrow();
    await expect(ownerDb.tenant.delete({ where: { id: tenantId } })).rejects.toThrow();
    expect(await ownerDb.trialGrant.count({ where: { id: grantId } })).toBe(1);
  });

  it('refuses an unknown programme, source or a negative amount', async () => {
    const someone = await ownerDb.user.create({ data: { authProviderId: `auth0|trial-x-${randomUUID()}`, email: `trial-x-${randomUUID()}@example.test` } });
    for (const data of [
      { userId: someone.id, tenantId, credits: 20, source: 'workspace_created', program: 'holiday' },
      { userId: someone.id, tenantId, credits: 20, source: 'staff' },
      { userId: someone.id, tenantId, credits: -1, source: 'workspace_created' },
    ]) {
      await expect(adminDb.trialGrant.create({ data })).rejects.toThrow(/check constraint|violates/i);
    }
  });
});

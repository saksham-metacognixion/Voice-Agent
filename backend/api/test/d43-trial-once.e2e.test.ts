import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Prisma, adminDb, isUniqueViolation } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlatformConfigService } from '../src/modules/config';
import { WalletService, claimTrial } from '../src/modules/wallet';
import type { FakeAuth0Tenant } from './auth0-double';
import { type TestUser, createUser, startD5Harness } from './d5-fixtures';

/*
 * ADR 0057: the free trial is the customer's, once, whatever number of workspaces they make.
 *
 * Every case asks the database, not the response: the rule is "one `trial_grants` row per
 * person and one ledger credit per grant", and a test that read only the balance on the
 * screen would pass with a second grant sitting in another workspace.
 */

let app: NestFastifyApplication;
let stop: () => Promise<void>;
let customerTenant: FakeAuth0Tenant;
let wallet: WalletService;

beforeAll(async () => {
  const harness = await startD5Harness({ workers: false });
  app = harness.app;
  stop = harness.stop;
  customerTenant = harness.customerTenant;
  wallet = app.get(WalletService);
});

afterAll(async () => {
  await stop?.();
  await adminDb.$disconnect();
});

async function auth(sub: string, workspaceId?: string): Promise<Record<string, string>> {
  return {
    authorization: `Bearer ${await customerTenant.mint(sub)}`,
    ...(workspaceId ? { 'x-workspace-id': workspaceId } : {}),
  };
}

function send(method: 'POST' | 'PATCH' | 'GET', url: string, headers: Record<string, string>, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createWorkspaceAs(user: TestUser, name = `Trial ${randomUUID().slice(0, 8)}`) {
  return send('POST', '/workspaces', await auth(user.sub), { name, country: 'CA', timezone: 'America/Toronto' });
}

function grantsOf(userId: string) {
  return adminDb.trialGrant.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
}

/** Every `trial` ledger row in every workspace the person is a member of. */
async function trialCreditsOf(userId: string) {
  const memberships = await adminDb.membership.findMany({ where: { userId }, select: { tenantId: true } });
  return adminDb.creditLedger.findMany({ where: { tenantId: { in: memberships.map((m) => m.tenantId) }, reason: 'trial' } });
}

async function balanceOf(tenantId: string): Promise<number> {
  const sum = await adminDb.creditLedger.aggregate({ where: { tenantId }, _sum: { delta: true } });
  return sum._sum.delta?.toNumber() ?? 0;
}

/** A workspace as the pre-ADR 0057 code left it: creator's audit row, owner, a `trial` row with ref_type `trial`. */
async function legacyWorkspace(user: TestUser, opts: { creatorAudit?: boolean; credits?: number } = {}) {
  const tenant = await adminDb.tenant.create({ data: { name: `Legacy ${randomUUID().slice(0, 8)}`, country: 'CA' } });
  await adminDb.membership.create({ data: { tenantId: tenant.id, userId: user.userId, role: 'owner' } });
  if (opts.creatorAudit !== false) {
    await adminDb.auditLog.create({
      data: { tenantId: tenant.id, actorUserId: user.userId, action: 'workspace.created', targetType: 'workspace', targetId: tenant.id },
    });
  }
  await wallet.withWallet(tenant.id, (_tx, w) =>
    w.grant({ credits: opts.credits ?? 20, reason: 'trial', refType: 'trial', expiresAt: new Date(Date.now() + 30 * 86_400_000) }),
  );
  return tenant.id;
}

function ledgerSnapshot(tenantIds: string[]) {
  return adminDb.creditLedger.findMany({
    where: { tenantId: { in: tenantIds } },
    orderBy: { id: 'asc' },
    select: { id: true, tenantId: true, delta: true, balanceAfter: true, reason: true, refType: true, refId: true, createdAt: true },
  });
}

// ---------------------------------------------------------------------------
describe('A. the first workspace', () => {
  it('grants exactly the trial, records one grant for the person, and links the ledger row to it', async () => {
    const user = await createUser('trial-first');
    const res = await createWorkspaceAs(user);
    expect(res.statusCode).toBe(201);
    const workspaceId = res.json().id as string;
    const { policy } = await app.get(PlatformConfigService).walletPolicy();

    const grants = await grantsOf(user.userId);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ program: 'signup', source: 'workspace_created', tenantId: workspaceId });
    expect(grants[0]!.credits.toNumber()).toBe(policy.trial_credits);

    const ledger = await adminDb.creditLedger.findMany({ where: { tenantId: workspaceId } });
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ reason: 'trial', refType: 'trial_grant', refId: grants[0]!.id });
    expect(ledger[0]!.delta.toNumber()).toBe(policy.trial_credits);
    expect(await balanceOf(workspaceId)).toBe(policy.trial_credits);

    const audit = await adminDb.auditLog.findFirstOrThrow({ where: { tenantId: workspaceId, action: 'workspace.created' } });
    expect(audit.metaJson).toMatchObject({ trial_credits: policy.trial_credits });
  });
});

// ---------------------------------------------------------------------------
describe('B. more workspaces', () => {
  it('creates the second and third workspace with no trial, and all three stay usable', async () => {
    const user = await createUser('trial-serial');
    const ids: string[] = [];
    for (const name of [`One ${randomUUID().slice(0, 6)}`, `Two ${randomUUID().slice(0, 6)}`, `Three ${randomUUID().slice(0, 6)}`]) {
      const res = await createWorkspaceAs(user, name);
      expect(res.statusCode).toBe(201);
      ids.push(res.json().id);
    }
    expect(new Set(ids).size).toBe(3);

    expect(await grantsOf(user.userId)).toHaveLength(1);
    expect(await trialCreditsOf(user.userId)).toHaveLength(1);
    expect(await balanceOf(ids[0]!)).toBe(20);
    expect(await balanceOf(ids[1]!)).toBe(0);
    expect(await balanceOf(ids[2]!)).toBe(0);

    // The later two said so in their audit row: 0, not the policy's 20.
    const audits = await adminDb.auditLog.findMany({ where: { tenantId: { in: ids.slice(1) }, action: 'workspace.created' } });
    expect(audits.map((a) => (a.metaJson as { trial_credits: number }).trial_credits)).toEqual([0, 0]);

    // Usable: listed, readable, and their wallet answers.
    const mine = await send('GET', '/workspaces', await auth(user.sub));
    expect(mine.json().map((w: { id: string }) => w.id).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const ws = await send('GET', '/workspace', await auth(user.sub, id));
      expect(ws.statusCode).toBe(200);
      expect(ws.json()).toMatchObject({ id, role: 'owner', plan_tier: 'trial' });
      expect((await send('GET', '/wallet', await auth(user.sub, id))).statusCode).toBe(200);
    }
    const agent = await send('POST', '/agents', await auth(user.sub, ids[2]), { template_id: 'receptionist' });
    expect(agent.statusCode).toBe(201);
  });
});

// ---------------------------------------------------------------------------
describe('C. renaming, deleting and recreating', () => {
  it('renaming the trial workspace and reusing its old name grants nothing', async () => {
    const user = await createUser('trial-rename');
    const original = `Original ${randomUUID().slice(0, 6)}`;
    const first = (await createWorkspaceAs(user, original)).json().id as string;

    const renamed = await send('PATCH', '/workspace', await auth(user.sub, first), { name: `Renamed ${randomUUID().slice(0, 6)}` });
    expect(renamed.statusCode).toBe(200);

    const again = await createWorkspaceAs(user, original);
    expect(again.statusCode).toBe(201);
    expect(again.json().id).not.toBe(first);
    expect(await balanceOf(again.json().id)).toBe(0);
    expect(await grantsOf(user.userId)).toHaveLength(1);
  });

  it('the same name again returns the existing workspace; a different name is a new one with no trial', async () => {
    const user = await createUser('trial-names');
    const name = `Same ${randomUUID().slice(0, 6)}`;
    const first = (await createWorkspaceAs(user, name)).json().id as string;

    const same = await createWorkspaceAs(user, name.toUpperCase());
    expect(same.json().id).toBe(first);
    const other = await createWorkspaceAs(user, `Different ${randomUUID().slice(0, 6)}`);
    expect(other.json().id).not.toBe(first);
    expect(await balanceOf(other.json().id)).toBe(0);
    expect(await trialCreditsOf(user.userId)).toHaveLength(1);
  });

  it('a workspace cannot be hard-deleted, and losing every workspace does not make the person eligible again', async () => {
    const user = await createUser('trial-delete');
    const name = `Doomed ${randomUUID().slice(0, 6)}`;
    const first = (await createWorkspaceAs(user, name)).json().id as string;
    const second = (await createWorkspaceAs(user)).json().id as string;

    // Neither can be removed from the database: the audit row, the ledger and the grant hold them.
    await expect(adminDb.tenant.delete({ where: { id: first } })).rejects.toThrow();
    await expect(adminDb.tenant.delete({ where: { id: second } })).rejects.toThrow();

    // What a §17 erasure can do is take the person out of them. The grant stays.
    await adminDb.membership.deleteMany({ where: { userId: user.userId } });
    expect(await grantsOf(user.userId)).toHaveLength(1);

    // Recreated, under the same name and another: no trial either way.
    const recreated = await createWorkspaceAs(user, name);
    expect(recreated.statusCode).toBe(201);
    expect(recreated.json().id).not.toBe(first);
    const another = await createWorkspaceAs(user);
    expect(await balanceOf(recreated.json().id)).toBe(0);
    expect(await balanceOf(another.json().id)).toBe(0);
    expect(await grantsOf(user.userId)).toHaveLength(1);
  });

  it('handing the trial workspace to someone else does not give its first owner another trial', async () => {
    const owner = await createUser('trial-handover');
    const first = (await createWorkspaceAs(owner)).json().id as string;
    const heir = await createUser('trial-heir');
    await adminDb.membership.create({ data: { tenantId: first, userId: heir.userId, role: 'admin' } });
    const moved = await send('POST', '/workspace/transfer-ownership', await auth(owner.sub, first), { user_id: heir.userId });
    expect(moved.statusCode).toBe(201);

    const next = await createWorkspaceAs(owner);
    expect(await balanceOf(next.json().id)).toBe(0);
    expect(await grantsOf(owner.userId)).toHaveLength(1);

    // The heir is another person who never had a trial: their own first workspace gets one.
    // Documented behaviour (ADR 0057): the trial follows who received it, not the workspace.
    const heirs = await createWorkspaceAs(heir);
    expect(await balanceOf(heirs.json().id)).toBe(20);
  });
});

// ---------------------------------------------------------------------------
describe('D. concurrent requests', () => {
  it('eight workspaces at once for one new person: all created, one grant, one credit, 20 credits in total', async () => {
    for (let round = 0; round < 3; round += 1) {
      const user = await createUser(`trial-race-${round}`);
      const headers = await auth(user.sub);
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          send('POST', '/workspaces', headers, { name: `Race ${round}-${i} ${randomUUID().slice(0, 6)}`, country: 'CA', timezone: 'America/Toronto' }),
        ),
      );
      expect(results.map((r) => r.statusCode)).toEqual(Array(8).fill(201));
      const ids = results.map((r) => r.json().id as string);
      expect(new Set(ids).size).toBe(8);

      expect(await grantsOf(user.userId)).toHaveLength(1);
      const credits = await trialCreditsOf(user.userId);
      expect(credits).toHaveLength(1);
      const balances = await Promise.all(ids.map(balanceOf));
      expect(balances.reduce((a, b) => a + b, 0)).toBe(20);
      expect(balances.filter((b) => b === 20)).toHaveLength(1);
      expect(credits[0]!.tenantId).toBe((await grantsOf(user.userId))[0]!.tenantId);
    }
  });

  it('the unique key decides: a claim that overlaps an open one waits for it and then claims nothing', async () => {
    const user = await createUser('trial-overlap');
    const [a, b] = await Promise.all([1, 2].map((i) => adminDb.tenant.create({ data: { name: `Overlap ${i} ${randomUUID().slice(0, 6)}`, country: 'CA' } })));

    const first = adminDb.$transaction(async (tx) => {
      const id = await claimTrial(tx, user.userId, a!.id, 20);
      await tx.$executeRaw`SELECT pg_sleep(0.6)`;
      return id;
    }, { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const started = Date.now();
    const second = await adminDb.$transaction((tx) => claimTrial(tx, user.userId, b!.id, 20), { timeout: 10_000 });
    const waited = Date.now() - started;

    expect(await first).toEqual(expect.any(String));
    expect(second).toBeNull();
    expect(waited).toBeGreaterThan(300); // it blocked on the first's index entry, not on luck
    const grants = await grantsOf(user.userId);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.tenantId).toBe(a!.id);
  });

  it('when the open claim rolls back, the waiting one takes the trial — exactly one survives', async () => {
    const user = await createUser('trial-overlap-rollback');
    const [a, b] = await Promise.all([1, 2].map((i) => adminDb.tenant.create({ data: { name: `Rollback ${i} ${randomUUID().slice(0, 6)}`, country: 'CA' } })));

    const first = adminDb
      .$transaction(async (tx) => {
        await claimTrial(tx, user.userId, a!.id, 20);
        await tx.$executeRaw`SELECT pg_sleep(0.6)`;
        throw new Error('injected failure after the claim');
      }, { timeout: 10_000 })
      .catch((error: Error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = await adminDb.$transaction((tx) => claimTrial(tx, user.userId, b!.id, 20), { timeout: 10_000 });

    expect(await first).toBe('injected failure after the claim');
    expect(second).toEqual(expect.any(String));
    const grants = await grantsOf(user.userId);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.tenantId).toBe(b!.id);
  });
});

// ---------------------------------------------------------------------------
describe('E. retries and failures', () => {
  it('the same request repeated grants once', async () => {
    const user = await createUser('trial-repeat');
    const name = `Repeat ${randomUUID().slice(0, 6)}`;
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await createWorkspaceAs(user, name)).json().id);
    expect(new Set(ids).size).toBe(1);
    expect(await grantsOf(user.userId)).toHaveLength(1);
    expect(await trialCreditsOf(user.userId)).toHaveLength(1);
  });

  it('a failure after the grant inside the transaction leaves nothing, and the retry grants exactly once', async () => {
    const user = await createUser('trial-crash');
    const name = `Crash ${randomUUID().slice(0, 6)}`;
    const real = wallet.trialGrant.bind(wallet);
    const spy = vi.spyOn(wallet, 'trialGrant').mockImplementationOnce(async (...args) => {
      await real(...args); // the claim and the ledger credit are written…
      throw new Error('injected wallet failure'); // …and then the transaction fails
    });

    const failed = await createWorkspaceAs(user, name);
    expect(failed.statusCode).toBe(500);
    spy.mockRestore();

    expect(await adminDb.tenant.findFirst({ where: { name } })).toBeNull();
    expect(await grantsOf(user.userId)).toHaveLength(0);
    expect(await adminDb.membership.count({ where: { userId: user.userId } })).toBe(0);

    const retried = await createWorkspaceAs(user, name);
    expect(retried.statusCode).toBe(201);
    expect(await balanceOf(retried.json().id)).toBe(20);
    expect(await grantsOf(user.userId)).toHaveLength(1);
    expect(await trialCreditsOf(user.userId)).toHaveLength(1);
  });

  it('direct grant attempts after the first change nothing, on any of the person’s workspaces', async () => {
    const user = await createUser('trial-direct');
    const first = (await createWorkspaceAs(user)).json().id as string;
    const second = (await createWorkspaceAs(user)).json().id as string;

    expect(await wallet.grantTrial(first, user.userId)).toBeNull();
    expect(await wallet.grantTrial(second, user.userId)).toBeNull();
    await Promise.all(Array.from({ length: 5 }, () => wallet.grantTrial(second, user.userId)));

    expect(await balanceOf(first)).toBe(20);
    expect(await balanceOf(second)).toBe(0);
    expect(await grantsOf(user.userId)).toHaveLength(1);
  });

  it('the database refuses a second grant row, a rewrite of one, and a second credit for one grant', async () => {
    const user = await createUser('trial-db');
    const first = (await createWorkspaceAs(user)).json().id as string;
    const [grant] = await grantsOf(user.userId);

    const duplicate = await adminDb.trialGrant
      .create({ data: { userId: user.userId, tenantId: first, credits: 20, source: 'workspace_created' } })
      .catch((error: unknown) => error);
    expect(isUniqueViolation(duplicate)).toBe(true);

    await expect(adminDb.trialGrant.update({ where: { id: grant!.id }, data: { credits: 0 } })).rejects.toThrow();
    await expect(adminDb.trialGrant.delete({ where: { id: grant!.id } })).rejects.toThrow();
    // The trigger that stops the owner role too is checked in backend/db/test/trial-grants.e2e.test.ts.

    const secondCredit = await adminDb.creditLedger
      .create({
        data: { tenantId: first, delta: new Prisma.Decimal(20), balanceAfter: new Prisma.Decimal(40), reason: 'trial', refType: 'trial_grant', refId: grant!.id },
      })
      .catch((error: unknown) => error);
    expect(isUniqueViolation(secondCredit)).toBe(true);
    expect(await grantsOf(user.userId)).toHaveLength(1);
    expect(await balanceOf(first)).toBe(20);
  });
});

// ---------------------------------------------------------------------------
describe('F. customers who had a trial before ADR 0057', () => {
  it('a creator with a legacy trial gets none, is recorded, and their old workspace is untouched', async () => {
    const user = await createUser('trial-legacy');
    const legacy = await legacyWorkspace(user);
    const before = await ledgerSnapshot([legacy]);

    const res = await createWorkspaceAs(user);
    expect(res.statusCode).toBe(201);
    expect(await balanceOf(res.json().id)).toBe(0);

    const grants = await grantsOf(user.userId);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ source: 'backfill', tenantId: legacy });
    expect(await ledgerSnapshot([legacy])).toEqual(before);
  });

  it('several legacy trials and purchased credits: no new trial, no balance or ledger row changed', async () => {
    const user = await createUser('trial-legacy-paid');
    const a = await legacyWorkspace(user);
    const b = await legacyWorkspace(user);
    await wallet.withWallet(b, (_tx, w) =>
      w.grant({ credits: 150, reason: 'purchase', refType: 'test', expiresAt: new Date(Date.now() + 365 * 86_400_000) }),
    );
    await wallet.debit(b, { credits: 7.5, reason: 'call', refType: 'call', refId: `call_legacy_${randomUUID()}` });
    const before = await ledgerSnapshot([a, b]);
    const balances = [await balanceOf(a), await balanceOf(b)];

    for (let i = 0; i < 3; i += 1) {
      const res = await createWorkspaceAs(user);
      expect(res.statusCode).toBe(201);
      expect(await balanceOf(res.json().id)).toBe(0);
    }

    expect(await ledgerSnapshot([a, b])).toEqual(before);
    expect([await balanceOf(a), await balanceOf(b)]).toEqual(balances);
    expect(balances).toEqual([20, 162.5]);
    expect(await grantsOf(user.userId)).toHaveLength(1);
  });

  it('owning a legacy trial workspace with no creator row on record also counts', async () => {
    const user = await createUser('trial-legacy-owner');
    await legacyWorkspace(user, { creatorAudit: false });
    const res = await createWorkspaceAs(user);
    expect(await balanceOf(res.json().id)).toBe(0);
    expect((await grantsOf(user.userId))[0]).toMatchObject({ source: 'backfill' });
  });

  it('an invited member of someone else’s trial workspace still gets a trial for their own first workspace', async () => {
    const owner = await createUser('trial-legacy-host');
    const hosted = await legacyWorkspace(owner);
    const member = await createUser('trial-legacy-guest');
    await adminDb.membership.create({ data: { tenantId: hosted, userId: member.userId, role: 'editor' } });

    const res = await createWorkspaceAs(member);
    expect(await balanceOf(res.json().id)).toBe(20);
  });

  it('someone made owner of another person’s legacy trial workspace keeps their own first trial', async () => {
    const creator = await createUser('trial-legacy-creator');
    const hosted = await legacyWorkspace(creator);
    const heir = await createUser('trial-legacy-heir');
    // The hand-over as it stands after the deploy: the creator's audit row stays, the owner changes.
    await adminDb.membership.update({ where: { tenantId_userId: { tenantId: hosted, userId: creator.userId } }, data: { role: 'admin' } });
    await adminDb.membership.create({ data: { tenantId: hosted, userId: heir.userId, role: 'owner' } });

    const heirs = await createWorkspaceAs(heir);
    expect(heirs.statusCode).toBe(201);
    expect(await balanceOf(heirs.json().id)).toBe(20);
    expect(await grantsOf(heir.userId)).toMatchObject([{ source: 'workspace_created', tenantId: heirs.json().id }]);

    // The trial stays the creator's: no longer the owner, still not eligible.
    const creators = await createWorkspaceAs(creator);
    expect(await balanceOf(creators.json().id)).toBe(0);
    expect(await grantsOf(creator.userId)).toMatchObject([{ source: 'backfill', tenantId: hosted }]);
  });

  it('the migration’s backfill marks the creator and the current owner, and can run twice', async () => {
    const creator = await createUser('trial-backfill-creator');
    const owner = await createUser('trial-backfill-owner');
    const tenant = await legacyWorkspace(creator);
    await adminDb.membership.update({
      where: { tenantId_userId: { tenantId: tenant, userId: creator.userId } },
      data: { role: 'admin' },
    });
    await adminDb.membership.create({ data: { tenantId: tenant, userId: owner.userId, role: 'owner' } });

    const migration = readFileSync(
      join(__dirname, '../../db/prisma/migrations/20261223090000_trial_grants_per_customer/migration.sql'),
      'utf8',
    );
    const backfill = migration.slice(migration.indexOf('INSERT INTO "trial_grants"'));
    await adminDb.$executeRawUnsafe(backfill);
    await adminDb.$executeRawUnsafe(backfill);

    for (const person of [creator, owner]) {
      const grants = await grantsOf(person.userId);
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({ source: 'backfill', tenantId: tenant });
      expect(grants[0]!.credits.toNumber()).toBe(20);
    }
  });

  it('the backfill leaves a person whose trial came from a grant alone (no second row, no mark on a later owner)', async () => {
    const original = await createUser('trial-backfill-new');
    const ws = (await createWorkspaceAs(original)).json().id as string;
    const later = await createUser('trial-backfill-later');
    await adminDb.membership.update({ where: { tenantId_userId: { tenantId: ws, userId: original.userId } }, data: { role: 'admin' } });
    await adminDb.membership.create({ data: { tenantId: ws, userId: later.userId, role: 'owner' } });

    const migration = readFileSync(
      join(__dirname, '../../db/prisma/migrations/20261223090000_trial_grants_per_customer/migration.sql'),
      'utf8',
    );
    await adminDb.$executeRawUnsafe(migration.slice(migration.indexOf('INSERT INTO "trial_grants"')));

    expect(await grantsOf(original.userId)).toHaveLength(1);
    expect(await grantsOf(later.userId)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe('GET /me says whether the next workspace starts with the trial', () => {
  const trialAvailable = async (user: TestUser) => (await send('GET', '/me', await auth(user.sub))).json().trial_available as boolean;

  it('true for a new person, false from their first workspace on, and reading it claims nothing', async () => {
    const user = await createUser('trial-me');
    expect(await trialAvailable(user)).toBe(true);
    expect(await trialAvailable(user)).toBe(true);
    expect(await grantsOf(user.userId)).toHaveLength(0);

    const first = await createWorkspaceAs(user);
    expect(await balanceOf(first.json().id)).toBe(20);
    expect(await trialAvailable(user)).toBe(false);
  });

  it('false for the creator of a legacy trial workspace, true for someone only made its owner or a member', async () => {
    const creator = await createUser('trial-me-legacy');
    const hosted = await legacyWorkspace(creator);
    const heir = await createUser('trial-me-heir');
    const member = await createUser('trial-me-member');
    await adminDb.membership.update({ where: { tenantId_userId: { tenantId: hosted, userId: creator.userId } }, data: { role: 'admin' } });
    await adminDb.membership.create({ data: { tenantId: hosted, userId: heir.userId, role: 'owner' } });
    await adminDb.membership.create({ data: { tenantId: hosted, userId: member.userId, role: 'editor' } });

    expect(await trialAvailable(creator)).toBe(false);
    expect(await trialAvailable(heir)).toBe(true);
    expect(await trialAvailable(member)).toBe(true);
    // A read records nothing: the backfill row is written by the claim.
    expect(await grantsOf(creator.userId)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe('G. agents in a trial workspace, by direct API call', () => {
  it('duplicating past the trial’s max_agents is refused, whatever the portal shows', async () => {
    const user = await createUser('trial-agents');
    const ws = (await createWorkspaceAs(user)).json().id as string;
    const headers = await auth(user.sub, ws);
    const first = await send('POST', '/agents', headers, { template_id: 'receptionist' });
    expect(first.statusCode).toBe(201);

    const copy = await send('POST', `/agents/${first.json().id}/duplicate`, headers, {});
    expect(copy.statusCode).toBe(400);
    expect(copy.json().code).toBe('PLAN_LIMIT');
    expect(await adminDb.agent.count({ where: { tenantId: ws, deletedAt: null } })).toBe(1);
    // No agent route moves credits (ADR 0009 / 0012): the trial balance is where it was.
    expect(await balanceOf(ws)).toBe(20);
  });
});

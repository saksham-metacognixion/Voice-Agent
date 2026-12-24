import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RedisCache, redisKeys } from '../src/modules/redis';
import { type FakeRetellGateway, startD5Harness, waitFor, waitForJob } from './d5-fixtures';
import { authFor, caller, paidWorkspace, publishedAgent, waitForNumber } from './d6-fixtures';

/*
 * "Live" needs a connected number (24 Dec). Publishing says which version runs; it never
 * puts a draft on the phone. An agent goes live through the activation's last step, or
 * when a number is added or pointed at it; an agent that is already live keeps its status.
 */

let app: NestFastifyApplication;
let retell: FakeRetellGateway;
let stop: () => Promise<void>;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;

beforeAll(async () => {
  const harness = await startD5Harness({ listen: true, workers: true });
  app = harness.app;
  retell = harness.retell;
  stop = harness.stop;
  auth = authFor(harness.customerTenant);
  call = caller(app);
});

afterAll(async () => {
  await stop?.();
  await adminDb.$disconnect();
});

const agentRow = (id: string) => adminDb.agent.findUniqueOrThrow({ where: { id } });

async function setup(label: string, publish: boolean) {
  const ws = await paidWorkspace(app, label, 'growth');
  const headers = await auth(ws.sub, ws.workspaceId);
  const agentId = await publishedAgent(call, headers, { publish });
  return { ws, headers, agentId };
}

async function goLive(headers: Record<string, string>, agentId: string) {
  const res = await call('POST', `/agents/${agentId}/activate`, headers, {});
  expect(res.status).toBe(202);
  return waitForJob(res.body.job_id as string, 30_000);
}

/** A new draft version ahead of the published one: a settings edit forks the frozen version. */
async function newVersion(headers: Record<string, string>, agentId: string): Promise<number> {
  const before = await agentRow(agentId);
  const res = await call('PATCH', `/agents/${agentId}/draft`, headers, { max_call_duration_s: before.maxCallDurationS === 1_200 ? 1_500 : 1_200 });
  expect(res.status).toBe(200);
  const after = await agentRow(agentId);
  expect(after.draftVersion).toBeGreaterThan(before.publishedVersion!);
  return after.draftVersion!;
}

async function buyNumber(headers: Record<string, string>, agentId: string) {
  const bought = await call('POST', '/numbers/buy', headers, { agent_id: agentId, country: 'CA' });
  expect(bought.status).toBe(202);
  const row = await waitForNumber((bought.body.number as { id: string }).id);
  expect(row.status).toBe('active');
  // The promotion follows the row going active inside the same bind.
  await waitFor('the agent to go live', async () => ((await agentRow(agentId)).status !== 'draft' ? true : null), 10_000);
  return row;
}

describe('the ordinary Publish', () => {
  it('with no number publishes the version and leaves the agent a draft', async () => {
    const { headers, agentId } = await setup('live-pub-none', false);
    const publishes = retell.countOf('publishAgent');

    const res = await call('POST', `/agents/${agentId}/publish`, headers, {});
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ version_no: 1, status: 'draft', already_published: false });
    const row = await agentRow(agentId);
    expect(row.status).toBe('draft');
    expect(row.publishedVersion).toBe(1);
    expect(retell.countOf('publishAgent') - publishes).toBe(1);

    const shown = await call('GET', `/agents/${agentId}`, headers);
    expect(shown.body).toMatchObject({ status: 'draft', published_version: 1, numbers_attached: 0 });

    // Asking again publishes nothing a second time and changes no status.
    const again = await call('POST', `/agents/${agentId}/publish`, headers, {});
    expect(again.body).toMatchObject({ status: 'draft', already_published: true });
    expect(retell.countOf('publishAgent') - publishes).toBe(1);
  }, 30_000);

  it('goes live once a number is added to the published agent, and the number answers', async () => {
    const { headers, agentId } = await setup('live-pub-buy', true);
    expect((await agentRow(agentId)).status).toBe('draft');

    const number = await buyNumber(headers, agentId);
    // The row goes active a moment before the promotion and the cache write that follow it.
    await waitFor('the agent to go live', async () => ((await agentRow(agentId)).status === 'live' ? true : null), 10_000);
    const cached = await waitFor('num:{e164}', () => app.get(RedisCache).getJson<{ agent_live: boolean }>(redisKeys.number(number.e164!)), 10_000);
    expect(cached).toMatchObject({ agent_live: true });
    const audit = await adminDb.auditLog.findMany({ where: { action: 'agent.activated', targetId: agentId } });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metaJson).toMatchObject({ number_id: number.id, via: 'number_added' });
  }, 40_000);

  it('with a number already connected, a draft that is published reads live', async () => {
    const { headers, agentId } = await setup('live-pub-connected', true);
    await buyNumber(headers, agentId);
    // A promotion that was missed: the number is connected, the row still says draft.
    await adminDb.agent.update({ where: { id: agentId }, data: { status: 'draft' } });

    const same = await call('POST', `/agents/${agentId}/publish`, headers, {});
    expect(same.body).toMatchObject({ status: 'live', already_published: true });
    expect((await agentRow(agentId)).status).toBe('live');

    await adminDb.agent.update({ where: { id: agentId }, data: { status: 'draft' } });
    const v = await newVersion(headers, agentId);
    const next = await call('POST', `/agents/${agentId}/publish`, headers, { version_no: v });
    expect(next.body).toMatchObject({ version_no: v, status: 'live', already_published: false });
    expect((await agentRow(agentId)).status).toBe('live');
  }, 40_000);

  it('a number pointed at a published draft puts that agent on the phone', async () => {
    const { headers, agentId } = await setup('live-repoint', true);
    const number = await buyNumber(headers, agentId);
    const other = await publishedAgent(call, headers, { name: 'Second agent' });
    expect((await agentRow(other)).status).toBe('draft');

    const moved = await call('PATCH', `/numbers/${number.id}`, headers, { agent_id: other });
    expect(moved.status).toBe(200);
    expect((await agentRow(other)).status).toBe('live');
    const audit = await adminDb.auditLog.findMany({ where: { action: 'agent.activated', targetId: other } });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metaJson).toMatchObject({ number_id: number.id, via: 'number_pointed' });
    expect(audit[0]!.actorUserId).not.toBeNull();

    // Pointing it there again promotes nothing and writes no second row.
    await call('PATCH', `/numbers/${number.id}`, headers, { agent_id: agentId });
    await call('PATCH', `/numbers/${number.id}`, headers, { agent_id: other });
    expect(await adminDb.auditLog.count({ where: { action: 'agent.activated', targetId: other } })).toBe(1);
  }, 40_000);
});

describe('go-live', () => {
  it('ends live with the number connected', async () => {
    const { headers, agentId } = await setup('live-go', false);
    await call('PUT', `/agents/${agentId}/phone-plan`, headers, { option: 'new', country: 'CA' });
    const job = await goLive(headers, agentId);
    expect(job.status).toBe('succeeded');
    expect((await agentRow(agentId)).status).toBe('live');
    expect(await adminDb.phoneNumber.count({ where: { agentId, status: 'active' } })).toBe(1);
  }, 40_000);

  it('a failed number purchase leaves a never-live agent a draft, and the retry buys once and publishes once', async () => {
    const { headers, agentId } = await setup('live-go-fail', false);
    await call('PUT', `/agents/${agentId}/phone-plan`, headers, { option: 'new', country: 'CA' });
    const publishes = retell.countOf('publishAgent');
    const purchases = retell.countOf('createPhoneNumber');

    const approval = vi.spyOn(retell, 'numberPurchaseApproval').mockReturnValue({ allowed: false, reason: 'not_approved' } as never);
    try {
      const failed = await goLive(headers, agentId);
      expect(failed.status).toBe('failed');
    } finally {
      approval.mockRestore();
    }
    const held = await agentRow(agentId);
    expect(held.status).toBe('draft');
    expect(held.publishedVersion).toBe(1);
    expect(retell.countOf('createPhoneNumber') - purchases).toBe(0);
    expect(await adminDb.phoneNumber.count({ where: { agentId } })).toBe(0);

    const retry = await goLive(headers, agentId);
    expect(retry.status).toBe('succeeded');
    expect((await agentRow(agentId)).status).toBe('live');
    expect(retell.countOf('publishAgent') - publishes).toBe(1);
    expect(retell.countOf('createPhoneNumber') - purchases).toBe(1);
    expect(await adminDb.phoneNumber.count({ where: { agentId } })).toBe(1);
  }, 60_000);

  it('Publish, go-live and a second go-live at once end in one publication, one number and a live agent', async () => {
    const { headers, agentId } = await setup('live-race', false);
    await call('PUT', `/agents/${agentId}/phone-plan`, headers, { option: 'new', country: 'CA' });
    const publishes = retell.countOf('publishAgent');
    const purchases = retell.countOf('createPhoneNumber');

    const [p1, p2, a1, a2] = await Promise.all([
      call('POST', `/agents/${agentId}/publish`, headers, {}),
      call('POST', `/agents/${agentId}/publish`, headers, {}),
      call('POST', `/agents/${agentId}/activate`, headers, {}),
      call('POST', `/agents/${agentId}/activate`, headers, {}),
    ]);
    // A publish that meets another one in flight is refused, never a second publication.
    for (const p of [p1, p2]) expect([201, 409]).toContain(p.status);
    expect(a1.status).toBe(202);
    expect(a2.status).toBe(202);
    expect(a2.body.job_id).toBe(a1.body.job_id);

    let job = await waitForJob(a1.body.job_id as string, 40_000);
    // The activation's own publish may have met the lease too; that attempt is over, so go again.
    if (job.status !== 'succeeded') job = await goLive(headers, agentId);
    expect(job.status).toBe('succeeded');

    expect((await agentRow(agentId)).status).toBe('live');
    expect(retell.countOf('publishAgent') - publishes).toBe(1);
    expect(retell.countOf('createPhoneNumber') - purchases).toBe(1);
    expect(await adminDb.phoneNumber.count({ where: { agentId } })).toBe(1);
  }, 90_000);
});

describe('an agent that is already live', () => {
  it('stays live, on its number, when a new version is published', async () => {
    const { headers, agentId } = await setup('live-new-version', false);
    await call('PUT', `/agents/${agentId}/phone-plan`, headers, { option: 'new', country: 'CA' });
    expect((await goLive(headers, agentId)).status).toBe('succeeded');
    const purchases = retell.countOf('createPhoneNumber');

    const v = await newVersion(headers, agentId);
    const res = await call('POST', `/agents/${agentId}/publish`, headers, { version_no: v });
    expect(res.body).toMatchObject({ version_no: v, status: 'live', already_published: false });
    const row = await agentRow(agentId);
    expect(row.status).toBe('live');
    expect(row.publishedVersion).toBe(v);
    expect(retell.countOf('createPhoneNumber') - purchases).toBe(0);
    expect(await adminDb.phoneNumber.count({ where: { agentId, status: 'active' } })).toBe(1);
  }, 60_000);

  it('published live before this rule, with no number, is not taken back to draft by a publish', async () => {
    const { headers, agentId } = await setup('live-legacy', true);
    await adminDb.agent.update({ where: { id: agentId }, data: { status: 'live' } });

    const same = await call('POST', `/agents/${agentId}/publish`, headers, {});
    expect(same.body).toMatchObject({ status: 'live', already_published: true });

    const v = await newVersion(headers, agentId);
    const res = await call('POST', `/agents/${agentId}/publish`, headers, { version_no: v });
    expect(res.body).toMatchObject({ version_no: v, status: 'live' });
    expect((await agentRow(agentId)).status).toBe('live');

    // A pause and resume is different: it puts the agent where it can be, and with no number that is a draft.
    await call('POST', `/agents/${agentId}/pause`, headers, {});
    const back = await call('POST', `/agents/${agentId}/resume`, headers, {});
    expect(back.body).toMatchObject({ status: 'draft', published_version: v });
  }, 40_000);

  it('a paused agent stays paused through a publish, and resumes live only with a number', async () => {
    const withNumber = await setup('live-pause-number', true);
    await buyNumber(withNumber.headers, withNumber.agentId);
    await call('POST', `/agents/${withNumber.agentId}/pause`, withNumber.headers, {});
    const v = await newVersion(withNumber.headers, withNumber.agentId);
    const published = await call('POST', `/agents/${withNumber.agentId}/publish`, withNumber.headers, { version_no: v });
    expect(published.body).toMatchObject({ status: 'paused' });
    const resumed = await call('POST', `/agents/${withNumber.agentId}/resume`, withNumber.headers, {});
    expect(resumed.body).toMatchObject({ status: 'live' });

    const without = await setup('live-pause-none', true);
    await call('POST', `/agents/${without.agentId}/pause`, without.headers, {});
    expect((await agentRow(without.agentId)).status).toBe('paused');
    const back = await call('POST', `/agents/${without.agentId}/resume`, without.headers, {});
    expect(back.body).toMatchObject({ status: 'draft', published_version: 1 });
  }, 60_000);
});

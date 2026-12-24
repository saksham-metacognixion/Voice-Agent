import type { Prisma } from '@portal/db';

/**
 * "Live" means a caller can ring the agent: a published version and a number connected to
 * it. Publishing decides the first half only, so nothing but a connected number moves a
 * draft to live (24 Dec: Publish alone made an agent read live with no number).
 */

/** A number a caller can ring: bound on the platform. A customer's own pause of it still counts as connected. */
export const CONNECTED_NUMBER = { status: { in: ['active', 'paused'] }, e164: { not: null } } satisfies Prisma.PhoneNumberWhereInput;

type Db = Pick<Prisma.TransactionClient, 'agent' | 'phoneNumber' | 'auditLog'>;

export async function hasConnectedNumber(db: Db, agentId: string): Promise<boolean> {
  return (await db.phoneNumber.count({ where: { agentId, ...CONNECTED_NUMBER } })) > 0;
}

/**
 * The status after a publish. A paused agent stays paused and a live one stays live (a new
 * version never takes an agent off the phone, and never downgrades one that was live
 * before this rule). A draft goes live only with a number connected.
 */
export function statusAfterPublish(current: string, connected: boolean): 'draft' | 'live' | 'paused' {
  if (current === 'paused') return 'paused';
  if (current === 'live') return 'live';
  return connected ? 'live' : 'draft';
}

/**
 * Where a paused agent goes back to: on the phone when it can be rung, a draft otherwise.
 * That includes an agent that read live with no number before this rule: a publish keeps
 * its status, a pause and resume puts it where it can be.
 */
export function statusAfterResume(published: boolean, connected: boolean): 'draft' | 'live' {
  return published && connected ? 'live' : 'draft';
}

/** Who connected the number, for the `agent.activated` audit row of a promotion. */
export interface PromotionRecord {
  tenantId: string;
  numberId: string;
  via: 'number_added' | 'number_pointed';
  actorUserId?: string | null;
  ip?: string | null;
}

/**
 * A number was just connected: a published draft becomes live. One conditional update, so
 * it is safe to repeat and to race with a publish (both take the agent's row lock, and the
 * publish reads the numbers after it holds the lock). Never touches a paused agent.
 *
 * With `record`, a promotion writes the `agent.activated` audit row `mark_live` writes for
 * a go-live. Pass a transaction, so the status and the row land together.
 */
export async function promoteIfConnected(db: Db, agentId: string, record?: PromotionRecord): Promise<boolean> {
  const { count } = await db.agent.updateMany({
    where: { id: agentId, status: 'draft', deletedAt: null, publishedVersion: { not: null }, phoneNumbers: { some: CONNECTED_NUMBER } },
    data: { status: 'live' },
  });
  if (count === 0) return false;
  if (record) {
    await db.auditLog.create({
      data: {
        tenantId: record.tenantId,
        actorUserId: record.actorUserId ?? null,
        action: 'agent.activated',
        targetType: 'agent',
        targetId: agentId,
        ip: record.ip ?? null,
        metaJson: { number_id: record.numberId, via: record.via, status: 'live' },
      },
    });
  }
  return true;
}

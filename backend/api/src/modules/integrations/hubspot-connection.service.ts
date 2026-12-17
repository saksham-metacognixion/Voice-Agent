import { Injectable, Logger } from '@nestjs/common';
import { type Prisma, adminDb, withWorkspace } from '@portal/db';
import {
  HUBSPOT_SCOPES,
  type IntegrationConnectResponse,
  type IntegrationConnection,
  type IntegrationConnectionStatus,
  type IntegrationDisconnectResponse,
  type IntegrationItem,
  type IntegrationReturnOutcome,
  integrationGate,
  missingScopes,
} from '@portal/schemas';
import { randomBytes } from 'node:crypto';
import { AppError } from '../../common/errors/app-error';
import { CONNECT_STATE_TTL_S, browserKeyHash, browserKeyMatches } from '../../common/http/connect-cookie';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';
import { EnvelopeUnreadable, IntegrationTokenCipher } from '../crypto';
import { RedisCache, redisKeys } from '../redis';
import { HubSpotGateway, HubSpotGrantRevoked, HubSpotRejected, HubSpotUnavailable, errorWords } from './hubspot.gateway';

const PROVIDER = 'hubspot';

interface ConnectState {
  workspaceId: string;
  userId: string;
  /** Hash of the key the starting browser holds in a cookie (`connect-cookie.ts`). */
  browser: string;
}

/** What HubSpot issued during one callback, for `abandon` to decide whether it may be revoked. */
interface IssuedGrant {
  workspaceId: string;
  refreshToken: string | null;
  /** The HubSpot account the grant is for; null while unknown. */
  accountId: string | null;
}

export interface StartedHubSpotConnect extends IntegrationConnectResponse {
  state: string;
  /** For the cookie only. Never in a body, a log or Redis. */
  browserKey: string;
}

/** A usable connection: what a send to HubSpot works on. Nothing stores the access token. */
export interface HubSpotAccess {
  workspaceId: string;
  connectionId: string;
  accountId: string;
  accessToken: string;
}

const CONNECTION_VIEW = {
  id: true,
  accountId: true,
  accountName: true,
  accountEmail: true,
  status: true,
  connectedAt: true,
  connector: { select: { name: true, email: true } },
} satisfies Prisma.IntegrationConnectionSelect;

/** A search no contact can match: the reserved `.invalid` domain is never a real address. */
const CHECK_LOOKUP = { email: 'connection-check@oraly.invalid', phone: null, nationalPhone: null };
/** An unproved connection is checked again this long after a failed check: quickly at first, then rarely. */
const CHECK_RETRY_MS = 2 * 60_000;
const CHECK_RETRY_SLOW_MS = 30 * 60_000;
/** Connections handed to the queue for a check by one tick. */
const CHECK_TICK_MAX = 50;

/** `not_connected`: there is no usable connection to check (none, or one waiting to be reconnected). */
export type ConnectionCheckOutcome = 'verified' | 'failed' | 'not_connected';

const byWorkspace = (workspaceId: string) => ({ tenantId_provider: { tenantId: workspaceId, provider: PROVIDER } });

/**
 * A workspace's HubSpot account (ADR 0055): connect, read the state, disconnect, and hand
 * out a fresh access token. One connection per workspace. Nothing here sends a lead.
 *
 * Every method is read → close → HubSpot or KMS → reopen to write: nothing awaits the
 * network inside `withWorkspace`.
 */
@Injectable()
export class HubSpotConnectionService {
  private readonly log = new Logger(HubSpotConnectionService.name);

  constructor(
    private readonly hubspot: HubSpotGateway,
    private readonly tokens: IntegrationTokenCipher,
    private readonly redis: RedisCache,
    private readonly config: PlatformConfigService,
  ) {}

  /** Whether this environment can connect a HubSpot account at all. */
  get available(): boolean {
    return this.hubspot.configured && this.tokens.configured;
  }

  private assertAvailable(): void {
    if (!this.available) throw new AppError('NOT_CONFIGURED', 'HubSpot cannot be connected in this environment.');
  }

  async overview(ctx: WorkspaceContext): Promise<IntegrationItem> {
    const row = await withWorkspace(ctx, (db) => db.integrationConnection.findUnique({ where: byWorkspace(ctx.workspaceId), select: CONNECTION_VIEW }));
    const connection: IntegrationConnection | null = row
      ? {
          status: row.status as IntegrationConnectionStatus,
          account_id: row.accountId,
          account_name: row.accountName,
          account_email: row.accountEmail,
          connected_at: row.connectedAt.toISOString(),
          connected_by: row.connector ? (row.connector.name ?? row.connector.email) : null,
        }
      : null;
    return { provider: PROVIDER, available: this.available, connection };
  }

  /**
   * POST /integrations/hubspot/connect. A new connection needs what switching a HubSpot
   * automation on needs: Leads for the workspace and a plan with integrations. The `state`
   * is a one-time handle to a Redis entry, and `browserKey` ties it to this browser, exactly
   * as the calendar's connect does (ADR 0051 §4).
   */
  async startConnect(ctx: WorkspaceContext): Promise<StartedHubSpotConnect> {
    this.assertAvailable();
    const [limits, { flags }] = await Promise.all([this.config.leadLimitsFor(ctx.workspaceId), this.config.flagsFor(ctx.workspaceId)]);
    if (integrationGate('lead.created', flags) !== 'ok') throw new AppError('LEADS_DISABLED', 'Leads is not available for this workspace yet.');
    if (!limits.integrations) throw new AppError('INTEGRATION_NOT_IN_PLAN', 'Integrations are included from the Growth pack up. Buy a larger pack to use them.');

    const state = randomBytes(32).toString('base64url');
    const browserKey = randomBytes(32).toString('base64url');
    const entry: ConnectState = { workspaceId: ctx.workspaceId, userId: ctx.userId, browser: browserKeyHash(browserKey) };
    const stored = await this.redis.set(redisKeys.integrationConnectState(state), JSON.stringify(entry), CONNECT_STATE_TTL_S);
    if (!stored) throw new AppError('UPSTREAM_UNAVAILABLE', 'We could not start the connection. Please try again in a moment.');
    return { url: this.hubspot.authUrl(state), state, browserKey };
  }

  /**
   * GET /integrations/hubspot/callback, where HubSpot sends the browser. Public, so it never
   * throws at a stranger: every path ends in an outcome the portal shows. A grant issued to
   * an attempt that fails is deleted at HubSpot unless it may be the one a working
   * connection runs on (`mayRevoke`).
   */
  async finishConnect(query: { state?: string; code?: string; error?: string }, ip: string | null, browserKey?: string): Promise<IntegrationReturnOutcome> {
    const started = await this.consumeState(query.state);
    if (!started) return 'expired';
    if (!browserKeyMatches(browserKey, started.browser)) {
      // Before HubSpot is asked anything: the code is left unexchanged and expires on its own.
      this.log.warn('hubspot connection not completed (expired): the redirect did not come back in the browser that started it');
      return 'expired';
    }
    if (query.error) return 'denied';
    if (!query.code || !this.available) return 'failed';

    const grant: IssuedGrant = { workspaceId: started.workspaceId, refreshToken: null, accountId: null };
    try {
      const issued = await this.hubspot.exchangeCode(query.code);
      grant.refreshToken = issued.refreshToken;
      grant.accountId = issued.hubId;
      if (!issued.refreshToken) return await this.abandon(grant, 'failed', 'no refresh token issued');

      const account = await this.hubspot.account(issued.accessToken);
      const accountId = issued.hubId ?? account?.hubId ?? null;
      grant.accountId = accountId;
      if (!accountId) return await this.abandon(grant, 'failed', 'the account could not be named');
      const granted = issued.scopes.length > 0 ? issued.scopes : (account?.scopes ?? []);
      if (missingScopes(granted, HUBSPOT_SCOPES).length > 0) return await this.abandon(grant, 'scopes_missing', 'a permission was not granted');

      // Ten minutes may have passed: the person must still be allowed to commit the workspace.
      const before = await withWorkspace(started.workspaceId, async (db) => ({
        member: await db.membership.findFirst({ where: { tenantId: started.workspaceId, userId: started.userId, role: { in: ['owner', 'admin'] } }, select: { id: true } }),
        existing: await db.integrationConnection.findUnique({ where: byWorkspace(started.workspaceId) }),
      }));
      if (!before.member) return await this.abandon(grant, 'failed', 'the member may no longer connect an account');

      const sameAccount = before.existing?.accountId === accountId;
      // Another account is replacing this one: its token is ours to delete. For the same
      // account the stored token may be the one just issued again, so it is left alone.
      const superseded = before.existing && !sameAccount ? await this.openQuietly(started.workspaceId, before.existing.refreshTokenJson) : null;

      const sealed = await this.tokens.seal(started.workspaceId, PROVIDER, issued.refreshToken);
      const data = {
        accountId,
        accountName: account?.domain ?? null,
        accountEmail: account?.userEmail ?? null,
        refreshTokenJson: sealed as unknown as Prisma.InputJsonValue,
        scopes: granted,
        status: 'active',
        connectedBy: started.userId,
        connectedAt: new Date(),
        // Another account has proved nothing yet. The same account again keeps what it proved.
        ...(sameAccount ? {} : { verifiedAt: null, ...CHECK_CLEARED }),
      };
      const connectionId = await withWorkspace(started.workspaceId, async (db) => {
        const row = await db.integrationConnection.upsert({
          where: byWorkspace(started.workspaceId),
          create: { tenantId: started.workspaceId, provider: PROVIDER, ...data },
          update: data,
          select: { id: true },
        });
        // Another account's contacts are other records: the leads are matched afresh there.
        if (before.existing && !sameAccount) await db.integrationLink.deleteMany({ where: { tenantId: started.workspaceId, provider: PROVIDER } });
        // What waited for this reconnect goes out on the next tick.
        await db.integrationDelivery.updateMany({ where: { tenantId: started.workspaceId, provider: PROVIDER, status: 'pending' }, data: { nextAttemptAt: new Date() } });
        await db.auditLog.create({
          data: {
            tenantId: started.workspaceId,
            actorUserId: started.userId,
            action: before.existing ? 'integration.reconnected' : 'integration.connected',
            targetType: 'integration_connection',
            targetId: row.id,
            ip,
            metaJson: { provider: PROVIDER, account: accountId, account_name: account?.domain ?? null, same_account: before.existing ? sameAccount : null },
          },
        });
        return row.id;
      });
      if (superseded) await this.hubspot.revoke(superseded);
      // The connection stands whatever the check finds; a check that fails here is tried again by the tick.
      await this.checkWith(started.workspaceId, connectionId, issued.accessToken).catch(() => undefined);
      return 'connected';
    } catch (error) {
      return await this.abandon(grant, 'failed', error instanceof Error ? error.message : 'unknown error');
    }
  }

  /**
   * DELETE /integrations/hubspot. Our copy goes whether or not HubSpot could be told;
   * `revoked` says which. The app stays listed in the HubSpot account until someone removes
   * it there, and the screen says so.
   */
  async disconnect(ctx: WorkspaceContext): Promise<IntegrationDisconnectResponse> {
    const row = await withWorkspace(ctx, (db) => db.integrationConnection.findUnique({ where: byWorkspace(ctx.workspaceId) }));
    if (!row) throw notConnected();
    const token = await this.openQuietly(ctx.workspaceId, row.refreshTokenJson);
    const revoked = token && this.hubspot.configured ? await this.hubspot.revoke(token) : false;
    await withWorkspace(ctx, async (db) => {
      const { count } = await db.integrationConnection.deleteMany({ where: { id: row.id, tenantId: ctx.workspaceId } });
      // The ids belong to the account that is leaving; another account's contacts are other records.
      if (count) await db.integrationLink.deleteMany({ where: { tenantId: ctx.workspaceId, provider: PROVIDER } });
      if (count === 0) return;
      await db.auditLog.create({
        data: {
          tenantId: ctx.workspaceId,
          actorUserId: ctx.userId,
          action: 'integration.disconnected',
          targetType: 'integration_connection',
          targetId: row.id,
          ip: ctx.ip ?? null,
          metaJson: { provider: PROVIDER, account: row.accountId, revoked, request_id: ctx.requestId ?? null },
        },
      });
    });
    return { disconnected: true, revoked };
  }

  /**
   * A fresh access token for the workspace's connection. A grant HubSpot refuses marks the
   * connection `needs_reconnect` once and answers `INTEGRATION_RECONNECT_REQUIRED` from then
   * on. HubSpot answers a refresh token with every refresh; when it is a new one it replaces
   * the stored one before the access token is handed out.
   */
  async accessFor(workspaceId: string): Promise<HubSpotAccess> {
    this.assertAvailable();
    const row = await withWorkspace(workspaceId, (db) => db.integrationConnection.findUnique({ where: byWorkspace(workspaceId) }));
    if (!row) throw notConnected();
    if (row.status !== 'active') throw reconnectRequired();
    let refreshToken: string;
    try {
      refreshToken = await this.tokens.open(workspaceId, PROVIDER, row.refreshTokenJson);
    } catch (error) {
      // The master could not be asked (KMS throttled, timed out, denied): the token may be fine.
      if (!(error instanceof EnvelopeUnreadable)) {
        this.log.warn(`integration connection ${row.id}: the token could not be opened right now (${error instanceof Error ? error.name : 'unknown error'})`);
        throw unreachable(new AccessFailure('token open', null, errorWords(error instanceof Error ? error.name : null)));
      }
      this.log.error(`integration connection ${row.id} holds a token that does not decrypt`);
      await this.markReconnect(workspaceId, row.id, 'undecryptable');
      throw reconnectRequired();
    }
    try {
      const issued = await this.hubspot.refresh(refreshToken);
      if (issued.refreshToken && issued.refreshToken !== refreshToken) {
        const sealed = await this.tokens.seal(workspaceId, PROVIDER, issued.refreshToken);
        // Only onto the row the old token was read from: a connection replaced meanwhile keeps its own.
        await withWorkspace(workspaceId, (db) =>
          db.integrationConnection.updateMany({ where: { id: row.id, tenantId: workspaceId, updatedAt: row.updatedAt }, data: { refreshTokenJson: sealed as unknown as Prisma.InputJsonValue } }),
        );
      }
      return { workspaceId, connectionId: row.id, accountId: row.accountId, accessToken: issued.accessToken };
    } catch (error) {
      if (error instanceof HubSpotGrantRevoked) {
        await this.markReconnect(workspaceId, row.id, 'grant_refused');
        throw reconnectRequired();
      }
      if (error instanceof AppError) throw error;
      if (error instanceof HubSpotUnavailable) throw unreachable(new AccessFailure(error.step, error.status, error.detail));
      throw unreachable(new AccessFailure('token store', null, errorWords(error instanceof Error ? error.name : null)));
    }
  }

  /**
   * Proves the connection without touching a contact: a fresh token, our own contact
   * properties made (a write to the account's schema, harmless to repeat) and one search that
   * matches nobody (a read). Passing sets `verified_at`, which is what lets an automation read
   * `running`. A failure is recorded as what it met and the connection is left as it was.
   */
  async verify(workspaceId: string, now = new Date()): Promise<ConnectionCheckOutcome> {
    let access: HubSpotAccess;
    try {
      access = await this.accessFor(workspaceId);
    } catch (error) {
      if (error instanceof AppError && (error.code === 'INTEGRATION_NOT_CONNECTED' || error.code === 'INTEGRATION_RECONNECT_REQUIRED' || error.code === 'NOT_CONFIGURED')) return 'not_connected';
      const why = error instanceof AppError && error.cause instanceof AccessFailure ? error.cause : new AccessFailure('token', null, null);
      await this.checkFailed(workspaceId, null, why, now);
      return 'failed';
    }
    return this.checkWith(workspaceId, access.connectionId, access.accessToken, now);
  }

  private async checkWith(workspaceId: string, connectionId: string, accessToken: string, now = new Date()): Promise<ConnectionCheckOutcome> {
    try {
      await this.hubspot.ensureContactProperties(accessToken);
      await this.hubspot.findContacts(accessToken, CHECK_LOOKUP);
    } catch (error) {
      const why =
        error instanceof HubSpotUnavailable || error instanceof HubSpotRejected
          ? new AccessFailure(error.step, error.status, error.detail)
          : new AccessFailure('check', null, errorWords(error instanceof Error ? error.name : null));
      this.log.warn(`integration connection ${connectionId}: the check did not pass (${[why.step, why.status === null ? null : `HTTP ${why.status}`, why.detail].filter(Boolean).join(', ')})`);
      await this.checkFailed(workspaceId, connectionId, why, now);
      return 'failed';
    }
    await withWorkspace(workspaceId, (db) => db.integrationConnection.updateMany({ where: { id: connectionId, tenantId: workspaceId }, data: { verifiedAt: now, ...CHECK_CLEARED } }));
    return 'verified';
  }

  private async checkFailed(workspaceId: string, connectionId: string | null, why: AccessFailure, now: Date): Promise<void> {
    await withWorkspace(workspaceId, (db) =>
      db.integrationConnection.updateMany({
        where: { tenantId: workspaceId, provider: PROVIDER, ...(connectionId ? { id: connectionId } : {}) },
        data: { checkedAt: now, checkAttempts: { increment: 1 }, checkStep: why.step, checkStatus: why.status, checkError: why.detail },
      }),
    );
  }

  /** A lead that arrived proves the connection as well as a check does. Writes only while it is unproved. */
  async markDelivered(workspaceId: string, connectionId: string, now = new Date()): Promise<void> {
    await adminDb.integrationConnection.updateMany({ where: { id: connectionId, tenantId: workspaceId, verifiedAt: null }, data: { verifiedAt: now, ...CHECK_CLEARED } });
  }

  /**
   * The workspaces whose connection is still to be proved and is due a check: never checked,
   * or last checked `CHECK_RETRY_MS` ago (`CHECK_RETRY_SLOW_MS` once it has failed
   * `slowAfter` times). Crosses workspaces, for the tick.
   */
  async dueForCheck(slowAfter: number, now = new Date()): Promise<string[]> {
    if (!this.available) return [];
    const rows = await adminDb.integrationConnection.findMany({
      where: connectionsDueWhere(slowAfter, now),
      select: { tenantId: true },
      orderBy: { checkedAt: { sort: 'asc', nulls: 'first' } },
      take: CHECK_TICK_MAX,
    });
    return rows.map((row) => row.tenantId);
  }

  private async markReconnect(workspaceId: string, connectionId: string, reason: string): Promise<void> {
    await withWorkspace(workspaceId, async (db) => {
      const { count } = await db.integrationConnection.updateMany({ where: { id: connectionId, tenantId: workspaceId, status: 'active' }, data: { status: 'needs_reconnect' } });
      if (count === 0) return;
      await db.auditLog.create({
        data: { tenantId: workspaceId, actorUserId: null, action: 'integration.reconnect_required', targetType: 'integration_connection', targetId: connectionId, ip: null, metaJson: { provider: PROVIDER, reason } },
      });
    });
  }

  /** The state's owner, exactly once: of two redirects carrying the same state only one deletes the key. */
  private async consumeState(state: string | undefined): Promise<ConnectState | null> {
    if (!state || !/^[A-Za-z0-9_-]{20,128}$/.test(state)) return null;
    const key = redisKeys.integrationConnectState(state);
    const raw = await this.redis.get(key);
    if (!raw || (await this.redis.del(key)) !== 1) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ConnectState>;
      return typeof parsed.workspaceId === 'string' && typeof parsed.userId === 'string' && typeof parsed.browser === 'string'
        ? { workspaceId: parsed.workspaceId, userId: parsed.userId, browser: parsed.browser }
        : null;
    } catch {
      return null;
    }
  }

  private async abandon(grant: IssuedGrant, outcome: IntegrationReturnOutcome, why: string): Promise<IntegrationReturnOutcome> {
    // `why` is ours or an Error message of ours; the gateway's errors never carry a response body.
    this.log.warn(`hubspot connection not completed (${outcome}): ${why}`);
    if (!grant.refreshToken) return outcome;
    if (await this.mayRevoke(grant)) await this.hubspot.revoke(grant.refreshToken);
    else this.log.warn('the token of the failed attempt was left at HubSpot: it may be the one the working connection uses');
    return outcome;
  }

  /**
   * HubSpot does not say whether two grants of one account share a refresh token, so a
   * failed attempt's token is deleted only when that cannot hurt: the workspace has no
   * working connection, or the attempt is known to be for a different account. The row is
   * read now: another callback may have stored one meanwhile.
   */
  private async mayRevoke(grant: IssuedGrant): Promise<boolean> {
    try {
      const current = await withWorkspace(grant.workspaceId, (db) => db.integrationConnection.findUnique({ where: byWorkspace(grant.workspaceId), select: { accountId: true, status: true } }));
      if (!current || current.status !== 'active') return true;
      return grant.accountId !== null && grant.accountId !== current.accountId;
    } catch {
      return false;
    }
  }

  private async openQuietly(workspaceId: string, stored: unknown): Promise<string | null> {
    try {
      return await this.tokens.open(workspaceId, PROVIDER, stored);
    } catch {
      return null;
    }
  }
}

/** The connections `dueForCheck` hands out, as a filter. */
export function connectionsDueWhere(slowAfter: number, now: Date): Prisma.IntegrationConnectionWhereInput {
  return {
    provider: PROVIDER,
    status: 'active',
    verifiedAt: null,
    OR: [
      { checkedAt: null },
      { checkAttempts: { lt: slowAfter }, checkedAt: { lte: new Date(now.getTime() - CHECK_RETRY_MS) } },
      { checkedAt: { lte: new Date(now.getTime() - CHECK_RETRY_SLOW_MS) } },
    ],
  };
}

const CHECK_CLEARED = { checkedAt: null, checkAttempts: 0, checkStep: null, checkStatus: null, checkError: null };

function notConnected(): AppError {
  return new AppError('INTEGRATION_NOT_CONNECTED', 'HubSpot is not connected.');
}

function reconnectRequired(): AppError {
  return new AppError('INTEGRATION_RECONNECT_REQUIRED', 'HubSpot stopped accepting our access. Connect it again.');
}

/** Why `accessFor` could not hand out a token, for whoever records the failure. Rides on the error's `cause`; the customer's message says none of it. */
export class AccessFailure {
  constructor(
    readonly step: string,
    readonly status: number | null,
    readonly detail: string | null,
  ) {}
}

function unreachable(why?: AccessFailure): AppError {
  const error = new AppError('UPSTREAM_UNAVAILABLE', 'We could not reach HubSpot. Please try again in a moment.');
  if (why) error.cause = why;
  return error;
}

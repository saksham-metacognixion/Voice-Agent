import { Injectable, Logger } from '@nestjs/common';
import { type Prisma, withWorkspace } from '@portal/db';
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
import { HubSpotGateway, HubSpotGrantRevoked, HubSpotUnavailable, errorWords } from './hubspot.gateway';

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
      };
      await withWorkspace(started.workspaceId, async (db) => {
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
      });
      if (superseded) await this.hubspot.revoke(superseded);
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

import { Injectable, Logger } from '@nestjs/common';
import { type Prisma, adminDb, withWorkspace } from '@portal/db';
import {
  type IntegrationConnectResponse,
  type IntegrationConnection,
  type IntegrationConnectionStatus,
  type IntegrationDisconnectResponse,
  type IntegrationItem,
  type ZohoReturnOutcome,
  ZOHO_SCOPES,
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
import { errorWords } from './hubspot.gateway';
import { AccessFailure } from './hubspot-connection.service';
import { type ZohoRegion, isZohoRegion, regionOfRedirect, zohoApiDomain } from './zoho-regions';
import { ZOHO_CHECK_LOOKUP, type ZohoOwnFields, ZohoGateway, ZohoGrantRevoked, ZohoRejected, ZohoUnavailable } from './zoho.gateway';

const PROVIDER = 'zoho';

interface ConnectState {
  provider: typeof PROVIDER;
  workspaceId: string;
  userId: string;
  /** Hash of the key the starting browser holds in a cookie (`connect-cookie.ts`). */
  browser: string;
}

export interface StartedZohoConnect extends IntegrationConnectResponse {
  state: string;
  /** For the cookie only. Never in a body, a log or Redis. */
  browserKey: string;
}

/** What Zoho's redirect back carries. All of it is a stranger's to write. */
export interface ZohoRedirect {
  state?: string;
  code?: string;
  error?: string;
  location?: string;
  accountsServer?: string;
}

/** A usable connection: what a request to the account's Zoho CRM works on. */
export interface ZohoAccess {
  workspaceId: string;
  connectionId: string;
  accountId: string;
  /** The account's own API origin, one of its region's hosts. */
  apiDomain: string;
  accessToken: string;
  /** When the account was connected (ms): with the id, what this process keys its copies on. */
  connectedAt: number;
}

interface CachedToken {
  accessToken: string;
  /** Not handed out past this. */
  until: number;
}

/**
 * An access token is used until this long before Zoho ends it. Zoho mints ten a refresh token
 * in ten minutes at most and keeps fifteen alive, so one is kept for its hour, not asked for
 * per request.
 */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** The names of our own fields in an account are read again after this long: someone may have deleted one. */
const FIELDS_KEPT_MS = 60 * 60_000;
/** An unproved connection is checked again this long after a failed check: quickly at first, then rarely. */
const CHECK_RETRY_MS = 2 * 60_000;
const CHECK_RETRY_SLOW_MS = 30 * 60_000;
/** Connections handed to the queue for a check by one tick. */
const CHECK_TICK_MAX = 50;
const CHECK_CLEARED = { checkedAt: null, checkAttempts: 0, checkStep: null, checkStatus: null, checkError: null };

/** `not_connected`: there is no usable connection to check (none, or one waiting to be reconnected). */
export type ZohoCheckOutcome = 'verified' | 'failed' | 'not_connected';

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
 * A workspace's Zoho CRM account (ADR 0056): connect, read the state, disconnect, and hand
 * out an access token. One connection per workspace. Nothing here sends a lead
 * (`ZohoDeliverySender` does).
 *
 * Every method is read → close → Zoho or KMS → reopen to write: nothing awaits the network
 * inside `withWorkspace`.
 *
 * The refresh token is stored as an envelope. The access token is kept in this process's
 * memory only, never in the database or Redis.
 */
@Injectable()
export class ZohoConnectionService {
  private readonly log = new Logger(ZohoConnectionService.name);
  /** By connection and the moment it was connected, so a reconnect never reads the token of the account before. */
  private readonly cached = new Map<string, CachedToken>();
  private readonly minting = new Map<string, Promise<CachedToken>>();
  /** Our own fields' names in each connected account, by the same key as the token. */
  private readonly fields = new Map<string, { names: ZohoOwnFields; until: number }>();

  constructor(
    private readonly zoho: ZohoGateway,
    private readonly tokens: IntegrationTokenCipher,
    private readonly redis: RedisCache,
    private readonly config: PlatformConfigService,
  ) {}

  /** Whether this environment can connect a Zoho CRM account at all. */
  get available(): boolean {
    return this.zoho.configured && this.tokens.configured;
  }

  private assertAvailable(): void {
    if (!this.available) throw new AppError('NOT_CONFIGURED', 'Zoho CRM cannot be connected in this environment.');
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
   * POST /integrations/zoho/connect. The same two conditions as HubSpot's connect: Leads for
   * the workspace and a plan with integrations. The `state` is a one-time handle to a Redis
   * entry, and `browserKey` ties it to this browser (ADR 0051 §4).
   */
  async startConnect(ctx: WorkspaceContext): Promise<StartedZohoConnect> {
    this.assertAvailable();
    const [limits, { flags }] = await Promise.all([this.config.leadLimitsFor(ctx.workspaceId), this.config.flagsFor(ctx.workspaceId)]);
    if (integrationGate('lead.created', flags) !== 'ok') throw new AppError('LEADS_DISABLED', 'Leads is not available for this workspace yet.');
    if (!limits.integrations) throw new AppError('INTEGRATION_NOT_IN_PLAN', 'Integrations are included from the Growth pack up. Buy a larger pack to use them.');

    const state = randomBytes(32).toString('base64url');
    const browserKey = randomBytes(32).toString('base64url');
    const entry: ConnectState = { provider: PROVIDER, workspaceId: ctx.workspaceId, userId: ctx.userId, browser: browserKeyHash(browserKey) };
    const stored = await this.redis.set(redisKeys.integrationConnectState(state), JSON.stringify(entry), CONNECT_STATE_TTL_S);
    if (!stored) throw new AppError('UPSTREAM_UNAVAILABLE', 'We could not start the connection. Please try again in a moment.');
    return { url: this.zoho.authUrl(state), state, browserKey };
  }

  /**
   * GET /integrations/zoho/callback, where Zoho sends the browser. Public, so it never throws
   * at a stranger: every path ends in an outcome the portal shows. Zoho issues a refresh
   * token of its own for every consent, so the one of an attempt that fails is always ours
   * to delete, and so is the one a reconnect replaces.
   */
  async finishConnect(query: ZohoRedirect, ip: string | null, browserKey?: string): Promise<ZohoReturnOutcome> {
    const started = await this.consumeState(query.state);
    if (!started) return 'expired';
    if (!browserKeyMatches(browserKey, started.browser)) {
      // Before Zoho is asked anything: the code is left unexchanged and expires on its own.
      this.log.warn('zoho connection not completed (expired): the redirect did not come back in the browser that started it');
      return 'expired';
    }
    // `no_org` is Zoho's word for an account with no Zoho CRM in it (seen 17 Dec): nobody declined anything.
    if (query.error) return query.error === 'no_org' ? 'no_account' : 'denied';
    if (!query.code || !this.available) return 'failed';
    // Before the client secret goes anywhere: the token server is ours to choose, not the redirect's.
    const region = regionOfRedirect(query.location, query.accountsServer);
    if (!region) return this.abandon(null, null, 'failed', 'the redirect named a data centre we do not know');

    let issuedToken: string | null = null;
    try {
      const issued = await this.zoho.exchangeCode(region, query.code);
      issuedToken = issued.refreshToken;
      if (!issued.refreshToken) return await this.abandon(region, null, 'failed', 'no refresh token issued');
      if (!issued.apiDomain) return await this.abandon(region, issuedToken, 'failed', 'the API address is not one of the data centre’s own');
      if (issued.scopes.length > 0 && missingScopes(issued.scopes, ZOHO_SCOPES).length > 0) {
        // An account with no Zoho CRM can still approve the search permission, the only one Zoho
        // offers it. Nothing of the CRM was granted, so nobody refused anything: it is `no_org` again.
        const noCrm = !issued.scopes.some((scope) => scope.startsWith('ZohoCRM.'));
        return await this.abandon(region, issuedToken, noCrm ? 'no_account' : 'scopes_missing', noCrm ? 'no Zoho CRM permission was granted' : 'a permission was not granted');
      }

      const org = await this.zoho.org(issued.apiDomain, issued.accessToken);
      if (!org) return await this.abandon(region, issuedToken, 'failed', 'the account could not be named');

      // Ten minutes may have passed: the person must still be allowed to commit the workspace.
      const before = await withWorkspace(started.workspaceId, async (db) => ({
        member: await db.membership.findFirst({ where: { tenantId: started.workspaceId, userId: started.userId, role: { in: ['owner', 'admin'] } }, select: { id: true } }),
        existing: await db.integrationConnection.findUnique({ where: byWorkspace(started.workspaceId) }),
      }));
      if (!before.member) return await this.abandon(region, issuedToken, 'failed', 'the member may no longer connect an account');

      const sameAccount = before.existing?.accountId === org.id;
      const replaced = before.existing ? await this.openQuietly(started.workspaceId, before.existing.refreshTokenJson) : null;
      const replacedRegion = before.existing && isZohoRegion(before.existing.region) ? before.existing.region : null;

      const sealed = await this.tokens.seal(started.workspaceId, PROVIDER, issued.refreshToken);
      const data = {
        accountId: org.id,
        accountName: org.name,
        // Zoho names the organisation, not the person who approved.
        accountEmail: null,
        region,
        apiDomain: issued.apiDomain,
        refreshTokenJson: sealed as unknown as Prisma.InputJsonValue,
        scopes: issued.scopes.length > 0 ? issued.scopes : [...ZOHO_SCOPES],
        status: 'active',
        connectedBy: started.userId,
        connectedAt: new Date(),
        // Another account has proved nothing yet. The same account again keeps what it proved.
        ...(sameAccount ? {} : { verifiedAt: null, ...CHECK_CLEARED }),
      };
      const connection = await withWorkspace(started.workspaceId, async (db) => {
        const row = await db.integrationConnection.upsert({
          where: byWorkspace(started.workspaceId),
          create: { tenantId: started.workspaceId, provider: PROVIDER, ...data },
          update: data,
          select: { id: true, connectedAt: true },
        });
        // Another account's leads are other records: ours are matched afresh there.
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
            metaJson: { provider: PROVIDER, account: org.id, account_name: org.name, region, same_account: before.existing ? sameAccount : null },
          },
        });
        return row;
      });
      // A person keeps twenty refresh tokens at Zoho and the oldest is dropped silently: the one replaced is removed now.
      if (replaced && replacedRegion && replaced !== issued.refreshToken) await this.zoho.revoke(replacedRegion, replaced);
      this.forget(connection.id);
      // The connection stands whatever the check finds; a check that fails here is tried again by the tick.
      await this.checkWith(
        { workspaceId: started.workspaceId, connectionId: connection.id, connectedAt: connection.connectedAt.getTime(), accountId: org.id, apiDomain: issued.apiDomain, accessToken: issued.accessToken },
      ).catch(() => undefined);
      return 'connected';
    } catch (error) {
      return await this.abandon(region, issuedToken, 'failed', error instanceof Error ? error.message : 'unknown error');
    }
  }

  /**
   * DELETE /integrations/zoho. Our copy goes whether or not Zoho could be told; `revoked`
   * says which.
   */
  async disconnect(ctx: WorkspaceContext): Promise<IntegrationDisconnectResponse> {
    const row = await withWorkspace(ctx, (db) => db.integrationConnection.findUnique({ where: byWorkspace(ctx.workspaceId) }));
    if (!row) throw notConnected();
    const token = await this.openQuietly(ctx.workspaceId, row.refreshTokenJson);
    const revoked = token && this.zoho.configured && isZohoRegion(row.region) ? await this.zoho.revoke(row.region, token) : false;
    this.forget(row.id);
    await withWorkspace(ctx, async (db) => {
      const { count } = await db.integrationConnection.deleteMany({ where: { id: row.id, tenantId: ctx.workspaceId } });
      if (count === 0) return;
      // The ids belong to the account that is leaving; another account's leads are other records.
      await db.integrationLink.deleteMany({ where: { tenantId: ctx.workspaceId, provider: PROVIDER } });
      await db.auditLog.create({
        data: {
          tenantId: ctx.workspaceId,
          actorUserId: ctx.userId,
          action: 'integration.disconnected',
          targetType: 'integration_connection',
          targetId: row.id,
          ip: ctx.ip ?? null,
          metaJson: { provider: PROVIDER, account: row.accountId, region: row.region, revoked, request_id: ctx.requestId ?? null },
        },
      });
    });
    return { disconnected: true, revoked };
  }

  /**
   * An access token for the workspace's connection: the one this process holds while it has
   * time left, else a new one. A grant Zoho refuses marks the connection `needs_reconnect`
   * once and answers `INTEGRATION_RECONNECT_REQUIRED` from then on. Callers asking at the
   * same moment share one refresh.
   */
  async accessFor(workspaceId: string, now = Date.now()): Promise<ZohoAccess> {
    this.assertAvailable();
    const row = await withWorkspace(workspaceId, (db) => db.integrationConnection.findUnique({ where: byWorkspace(workspaceId) }));
    if (!row) throw notConnected();
    if (row.status !== 'active') throw reconnectRequired();
    const region = isZohoRegion(row.region) ? row.region : null;
    // Read back through the same check it was stored through: a row edited by hand cannot send a token elsewhere.
    const apiDomain = region ? zohoApiDomain(region, row.apiDomain) : null;
    if (!region || !apiDomain) {
      this.log.error(`integration connection ${row.id} has no usable data centre`);
      await this.markReconnect(workspaceId, row.id, 'region_unusable');
      throw reconnectRequired();
    }
    const key = `${row.id}:${row.connectedAt.getTime()}`;
    const held = this.cached.get(key);
    if (held && held.until > now) return { workspaceId, connectionId: row.id, connectedAt: row.connectedAt.getTime(), accountId: row.accountId, apiDomain, accessToken: held.accessToken };

    let minting = this.minting.get(key);
    if (!minting) {
      minting = this.mint(workspaceId, row.id, region, row.refreshTokenJson, now).finally(() => this.minting.delete(key));
      this.minting.set(key, minting);
    }
    const fresh = await minting;
    for (const other of this.cached.keys()) if (other.startsWith(`${row.id}:`)) this.cached.delete(other);
    this.cached.set(key, fresh);
    return { workspaceId, connectionId: row.id, connectedAt: row.connectedAt.getTime(), accountId: row.accountId, apiDomain, accessToken: fresh.accessToken };
  }

  /**
   * The names of our own fields in the connected account, made there when any is missing.
   * Zoho takes a write that names a field it does not have and drops the value without a
   * word, so the names are read before a lead is written, never guessed. Kept for an hour.
   */
  async fieldsFor(access: ZohoAccess, now = Date.now()): Promise<ZohoOwnFields> {
    const key = `${access.connectionId}:${access.connectedAt}`;
    const held = this.fields.get(key);
    if (held && held.until > now) return held.names;
    const names = await this.zoho.ensureLeadFields(access.apiDomain, access.accessToken);
    this.fields.set(key, { names, until: now + FIELDS_KEPT_MS });
    return names;
  }

  /** Zoho refused a token this process still held: the next `accessFor` asks for a new one. */
  forgetToken(access: ZohoAccess): void {
    this.cached.delete(`${access.connectionId}:${access.connectedAt}`);
  }

  /** The names are read again before the next write. Called by the connection check. */
  forgetFields(access: ZohoAccess): void {
    this.fields.delete(`${access.connectionId}:${access.connectedAt}`);
  }

  /**
   * Proves the connection without touching a lead: a token, our own fields made on the Leads
   * module (a write to the account's settings, harmless to repeat) and one search that matches
   * nobody (a read). Passing sets `verified_at`, which is what lets an automation read
   * `running`. A failure is recorded as what it met and the connection is left as it was.
   */
  async verify(workspaceId: string, now = new Date()): Promise<ZohoCheckOutcome> {
    let access: ZohoAccess;
    try {
      access = await this.accessFor(workspaceId);
    } catch (error) {
      if (error instanceof AppError && (error.code === 'INTEGRATION_NOT_CONNECTED' || error.code === 'INTEGRATION_RECONNECT_REQUIRED' || error.code === 'NOT_CONFIGURED')) return 'not_connected';
      const why = error instanceof AppError && error.cause instanceof AccessFailure ? error.cause : new AccessFailure('token', null, null);
      await this.checkFailed(workspaceId, null, why, now);
      return 'failed';
    }
    return this.checkWith(access, now);
  }

  private async checkWith(access: ZohoAccess, now = new Date()): Promise<ZohoCheckOutcome> {
    const { workspaceId, connectionId } = access;
    try {
      this.forgetFields(access);
      await this.fieldsFor(access);
      await this.zoho.findLeads(access.apiDomain, access.accessToken, ZOHO_CHECK_LOOKUP);
    } catch (error) {
      const why =
        error instanceof ZohoUnavailable || error instanceof ZohoRejected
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
      where: {
        provider: PROVIDER,
        status: 'active',
        verifiedAt: null,
        OR: [
          { checkedAt: null },
          { checkAttempts: { lt: slowAfter }, checkedAt: { lte: new Date(now.getTime() - CHECK_RETRY_MS) } },
          { checkedAt: { lte: new Date(now.getTime() - CHECK_RETRY_SLOW_MS) } },
        ],
      },
      select: { tenantId: true },
      orderBy: { checkedAt: { sort: 'asc', nulls: 'first' } },
      take: CHECK_TICK_MAX,
    });
    return rows.map((row) => row.tenantId);
  }

  private async mint(workspaceId: string, connectionId: string, region: ZohoRegion, stored: unknown, now: number): Promise<CachedToken> {
    let refreshToken: string;
    try {
      refreshToken = await this.tokens.open(workspaceId, PROVIDER, stored);
    } catch (error) {
      // The master could not be asked (KMS throttled, timed out, denied): the token may be fine.
      if (!(error instanceof EnvelopeUnreadable)) {
        this.log.warn(`integration connection ${connectionId}: the token could not be opened right now (${error instanceof Error ? error.name : 'unknown error'})`);
        throw unreachable(new AccessFailure('token open', null, errorWords(error instanceof Error ? error.name : null)));
      }
      this.log.error(`integration connection ${connectionId} holds a token that does not decrypt`);
      await this.markReconnect(workspaceId, connectionId, 'undecryptable');
      throw reconnectRequired();
    }
    try {
      const issued = await this.zoho.refresh(region, refreshToken);
      return { accessToken: issued.accessToken, until: now + Math.max(issued.expiresInS * 1000 - TOKEN_MARGIN_MS, 0) };
    } catch (error) {
      if (error instanceof ZohoGrantRevoked) {
        await this.markReconnect(workspaceId, connectionId, 'grant_refused');
        throw reconnectRequired();
      }
      if (error instanceof ZohoUnavailable) throw unreachable(new AccessFailure(error.step, error.status, error.detail));
      throw unreachable(new AccessFailure('token', null, errorWords(error instanceof Error ? error.name : null)));
    }
  }

  /** Drops what this process holds for a connection. Another process drops its own when the hour ends, or sooner on a reconnect. */
  private forget(connectionId: string): void {
    for (const key of this.cached.keys()) if (key.startsWith(`${connectionId}:`)) this.cached.delete(key);
    for (const key of this.fields.keys()) if (key.startsWith(`${connectionId}:`)) this.fields.delete(key);
  }

  private async markReconnect(workspaceId: string, connectionId: string, reason: string): Promise<void> {
    this.forget(connectionId);
    await withWorkspace(workspaceId, async (db) => {
      const { count } = await db.integrationConnection.updateMany({ where: { id: connectionId, tenantId: workspaceId, status: 'active' }, data: { status: 'needs_reconnect' } });
      if (count === 0) return;
      await db.auditLog.create({
        data: { tenantId: workspaceId, actorUserId: null, action: 'integration.reconnect_required', targetType: 'integration_connection', targetId: connectionId, ip: null, metaJson: { provider: PROVIDER, reason } },
      });
    });
  }

  /**
   * The state's owner, exactly once: of two redirects carrying the same state only one
   * deletes the key. A state another product's connect made is not ours.
   */
  private async consumeState(state: string | undefined): Promise<ConnectState | null> {
    if (!state || !/^[A-Za-z0-9_-]{20,128}$/.test(state)) return null;
    const key = redisKeys.integrationConnectState(state);
    const raw = await this.redis.get(key);
    if (!raw) return null;
    let parsed: Partial<ConnectState>;
    try {
      parsed = JSON.parse(raw) as Partial<ConnectState>;
    } catch {
      return null;
    }
    if (parsed.provider !== PROVIDER) return null;
    if ((await this.redis.del(key)) !== 1) return null;
    return typeof parsed.workspaceId === 'string' && typeof parsed.userId === 'string' && typeof parsed.browser === 'string'
      ? { provider: PROVIDER, workspaceId: parsed.workspaceId, userId: parsed.userId, browser: parsed.browser }
      : null;
  }

  private async abandon(region: ZohoRegion | null, refreshToken: string | null, outcome: ZohoReturnOutcome, why: string): Promise<ZohoReturnOutcome> {
    // `why` is ours or an Error message of ours; the gateway's errors never carry a response body.
    this.log.warn(`zoho connection not completed (${outcome}): ${why}`);
    if (region && refreshToken) await this.zoho.revoke(region, refreshToken);
    return outcome;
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
  return new AppError('INTEGRATION_NOT_CONNECTED', 'Zoho CRM is not connected.');
}

function reconnectRequired(): AppError {
  return new AppError('INTEGRATION_RECONNECT_REQUIRED', 'Zoho CRM stopped accepting our access. Connect it again.');
}

function unreachable(why?: AccessFailure): AppError {
  const error = new AppError('UPSTREAM_UNAVAILABLE', 'We could not reach Zoho CRM. Please try again in a moment.');
  if (why) error.cause = why;
  return error;
}

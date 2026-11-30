import { Injectable, Logger } from '@nestjs/common';
import { type Prisma, withWorkspace } from '@portal/db';
import {
  type CalendarConnectResponse,
  type CalendarDisconnectResponse,
  type CalendarListResponse,
  type CalendarOverview,
  type CalendarReturnOutcome,
  type SelectCalendarRequest,
  missingScopes,
} from '@portal/schemas';
import { randomBytes, randomUUID } from 'node:crypto';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import { CalendarTokenCipher, EnvelopeUnreadable } from '../crypto';
import { RedisCache, redisKeys } from '../redis';
import { CONNECT_STATE_TTL_S, browserKeyHash, browserKeyMatches } from './connect-cookie';
import { type GoogleCalendar, GoogleCalendarGateway, GoogleCalendarMissing, GoogleGrantRevoked, GoogleUnavailable } from './google-calendar.gateway';

export { CONNECT_STATE_TTL_S };

interface ConnectState {
  workspaceId: string;
  userId: string;
  /** Hash of the key the starting browser holds in a cookie (`connect-cookie.ts`). */
  browser: string;
}

/** What Google issued during one callback, for `abandon` to decide whether it may be revoked. */
interface IssuedGrant {
  workspaceId: string;
  token: string | null;
  accessToken: string | null;
  /** The account's address once asked for: `undefined` = not asked yet, `null` = Google did not say. */
  account?: string | null;
}

/** A usable connection with a calendar chosen: what availability and booking work on. */
export interface CalendarAccess {
  workspaceId: string;
  accessToken: string;
  connectionId: string;
  calendarId: string;
}

export interface StartedConnect extends CalendarConnectResponse {
  state: string;
  /** For the cookie only. Never in a body, a log or Redis. */
  browserKey: string;
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const CONNECTION_VIEW = {
  id: true,
  provider: true,
  accountEmail: true,
  status: true,
  calendarId: true,
  calendarName: true,
  calendarTimezone: true,
  connectedAt: true,
  connector: { select: { name: true, email: true } },
} satisfies Prisma.CalendarConnectionSelect;

/**
 * The business's own Google Calendar (ADR 0051): connect, choose a calendar, disconnect.
 * One connection per workspace.
 *
 * Every method is read → close → Google or KMS → reopen to write: nothing here awaits the
 * network inside `withWorkspace`.
 */
@Injectable()
export class CalendarService {
  private readonly log = new Logger(CalendarService.name);

  constructor(
    private readonly google: GoogleCalendarGateway,
    private readonly tokens: CalendarTokenCipher,
    private readonly redis: RedisCache,
  ) {}

  private get available(): boolean {
    return this.google.configured && this.tokens.configured;
  }

  private assertAvailable(): void {
    if (!this.available) throw new AppError('NOT_CONFIGURED', 'Calendar connections are not available in this environment.');
  }

  async overview(ctx: WorkspaceContext): Promise<CalendarOverview> {
    const row = await withWorkspace(ctx, (db) => db.calendarConnection.findUnique({ where: { tenantId: ctx.workspaceId }, select: CONNECTION_VIEW }));
    return {
      available: this.available,
      connection: row
        ? {
            provider: 'google',
            account_email: row.accountEmail,
            status: row.status,
            calendar: row.calendarId ? { id: row.calendarId, name: row.calendarName ?? row.calendarId, timezone: row.calendarTimezone } : null,
            connected_at: row.connectedAt.toISOString(),
            connected_by: row.connector ? (row.connector.name ?? row.connector.email) : null,
          }
        : null,
    };
  }

  /**
   * POST /calendar/google/connect. The `state` is an unguessable handle to a Redis entry
   * naming who started this, not a signed value: it can be used once and only for ten
   * minutes, and it is what ties Google's redirect to a workspace. `browserKey` ties it to
   * this browser: the controller sets it as a cookie and the callback must bring it back,
   * so a link handed to someone else connects nothing.
   */
  async startConnect(ctx: WorkspaceContext): Promise<StartedConnect> {
    this.assertAvailable();
    const state = randomBytes(32).toString('base64url');
    const browserKey = randomBytes(32).toString('base64url');
    const entry: ConnectState = { workspaceId: ctx.workspaceId, userId: ctx.userId, browser: browserKeyHash(browserKey) };
    const stored = await this.redis.set(redisKeys.calendarConnectState(state), JSON.stringify(entry), CONNECT_STATE_TTL_S);
    if (!stored) throw new AppError('UPSTREAM_UNAVAILABLE', 'We could not start the connection. Please try again in a moment.');
    return { url: this.google.authUrl(state), state, browserKey };
  }

  /**
   * GET /calendar/google/callback, where Google sends the browser. Public, so it never
   * throws at a stranger: every path ends in an outcome the portal shows. Whatever goes
   * wrong after Google issued a grant, that grant is revoked unless it may be the grant a
   * working connection runs on (`mayRevoke`), so a failed connection leaves nothing behind
   * at Google and breaks nothing that worked.
   */
  async finishConnect(query: { state?: string; code?: string; error?: string }, ip: string | null, browserKey?: string): Promise<CalendarReturnOutcome> {
    const started = await this.consumeState(query.state);
    if (!started) return 'expired';
    if (!browserKeyMatches(browserKey, started.browser)) {
      // Before Google is asked anything: the code is left unexchanged and expires on its own.
      this.log.warn('calendar connection not completed (expired): the redirect did not come back in the browser that started it');
      return 'expired';
    }
    if (query.error) return 'denied';
    if (!query.code || !this.available) return 'failed';

    const grant: IssuedGrant = { workspaceId: started.workspaceId, token: null, accessToken: null };
    try {
      const issued = await this.google.exchangeCode(query.code);
      grant.token = issued.refreshToken ?? issued.accessToken;
      grant.accessToken = issued.accessToken;
      if (!issued.refreshToken) return await this.abandon(grant, 'failed', 'no refresh token issued');
      // Google's consent screen lets a person untick a permission. Booking needs all three.
      if (missingScopes(issued.scope).length > 0) return await this.abandon(grant, 'scopes_missing', 'a permission was not granted');

      const calendars = await this.google.listOwnedCalendars(issued.accessToken);
      const accountEmail = calendars.find((c) => c.primary)?.id ?? (await this.google.accountEmail(issued.accessToken));
      grant.account = accountEmail;

      // Ten minutes may have passed: the person must still be allowed to commit the workspace.
      const before = await withWorkspace(started.workspaceId, async (db) => ({
        member: await db.membership.findFirst({ where: { tenantId: started.workspaceId, userId: started.userId, role: { in: ['owner', 'admin'] } }, select: { id: true } }),
        existing: await db.calendarConnection.findUnique({ where: { tenantId: started.workspaceId } }),
      }));
      if (!before.member) return await this.abandon(grant, 'failed', 'the member may no longer connect a calendar');

      // Three answers, not two: with either address unknown this may still be the same account.
      const storedEmail = before.existing?.accountEmail ?? null;
      const sameAccount = storedEmail !== null && accountEmail !== null && sameAddress(storedEmail, accountEmail);
      const differentAccount = storedEmail !== null && accountEmail !== null && !sameAccount;
      // A different account is replacing this one: its grant is ours to end. For the same
      // account the old token belongs to the grant just renewed, and revoking it would end
      // both, so the old token is revoked only when the accounts are known to differ.
      const superseded = before.existing && differentAccount ? await this.openQuietly(started.workspaceId, before.existing.refreshTokenJson) : null;
      const kept = sameAccount ? calendars.find((c) => c.id === before.existing!.calendarId) : undefined;

      const id = before.existing?.id ?? randomUUID();
      const sealed = await this.tokens.seal(started.workspaceId, issued.refreshToken);
      const data = {
        provider: 'google',
        accountEmail,
        refreshTokenJson: sealed as unknown as Prisma.InputJsonValue,
        scopes: issued.scope.split(/\s+/).filter(Boolean),
        status: 'active' as const,
        calendarId: kept?.id ?? null,
        calendarName: kept?.name ?? null,
        calendarTimezone: kept?.timezone ?? null,
        connectedBy: started.userId,
        connectedAt: new Date(),
      };
      await withWorkspace(started.workspaceId, async (db) => {
        const row = await db.calendarConnection.upsert({ where: { tenantId: started.workspaceId }, create: { id, tenantId: started.workspaceId, ...data }, update: data, select: { id: true } });
        await db.auditLog.create({
          data: {
            tenantId: started.workspaceId,
            actorUserId: started.userId,
            action: before.existing ? 'calendar.reconnected' : 'calendar.connected',
            targetType: 'calendar_connection',
            targetId: row.id,
            ip,
            metaJson: { provider: 'google', account: accountEmail, same_account: sameAccount ? true : differentAccount ? false : null },
          },
        });
      });
      if (superseded) await this.google.revoke(superseded);
      return 'connected';
    } catch (error) {
      return await this.abandon(grant, 'failed', error instanceof Error ? error.message : 'unknown error');
    }
  }

  /** GET /calendar/google/calendars: the calendars the booking can go into. */
  async listCalendars(ctx: WorkspaceContext): Promise<CalendarListResponse> {
    const { calendars, selectedId } = await this.ownedCalendars(ctx);
    return { items: calendars.map((c) => ({ ...c, selected: c.id === selectedId })) };
  }

  /** PUT /calendar/google/calendar. The id must be one Google lists for this account now. */
  async selectCalendar(ctx: WorkspaceContext, body: SelectCalendarRequest): Promise<CalendarOverview> {
    const { calendars, connectionId } = await this.ownedCalendars(ctx);
    const chosen = calendars.find((c) => c.id === body.calendar_id);
    if (!chosen) throw new AppError('VALIDATION_FAILED', 'Choose one of the calendars this account owns.', [{ field: 'calendar_id', message: 'Not a calendar this account owns.' }]);
    await withWorkspace(ctx, async (db) => {
      // `updateMany` on the id read before Google was asked: a connection replaced meanwhile is not touched.
      const { count } = await db.calendarConnection.updateMany({
        where: { id: connectionId, tenantId: ctx.workspaceId, status: 'active' },
        data: { calendarId: chosen.id, calendarName: chosen.name, calendarTimezone: chosen.timezone },
      });
      if (count === 0) throw new AppError('CALENDAR_NOT_CONNECTED', 'No calendar is connected.');
      await db.auditLog.create({
        data: {
          tenantId: ctx.workspaceId,
          actorUserId: ctx.userId,
          action: 'calendar.selected',
          targetType: 'calendar_connection',
          targetId: connectionId,
          ip: ctx.ip ?? null,
          metaJson: { calendar: chosen.name, primary: chosen.primary, request_id: ctx.requestId ?? null },
        },
      });
    });
    return this.overview(ctx);
  }

  /**
   * DELETE /calendar/google. Our copy goes whether or not Google could be told; `revoked`
   * says which, so the screen can point the owner at their Google account when it is false.
   * A grant Google already dropped (the usual `needs_reconnect`) counts as revoked.
   */
  async disconnect(ctx: WorkspaceContext): Promise<CalendarDisconnectResponse> {
    const row = await withWorkspace(ctx, (db) => db.calendarConnection.findUnique({ where: { tenantId: ctx.workspaceId } }));
    if (!row) throw new AppError('CALENDAR_NOT_CONNECTED', 'No calendar is connected.');
    const token = await this.openQuietly(ctx.workspaceId, row.refreshTokenJson);
    const revoked = token && this.google.configured ? await this.google.revoke(token) : false;
    await withWorkspace(ctx, async (db) => {
      const { count } = await db.calendarConnection.deleteMany({ where: { id: row.id, tenantId: ctx.workspaceId } });
      if (count === 0) return;
      await db.auditLog.create({
        data: {
          tenantId: ctx.workspaceId,
          actorUserId: ctx.userId,
          action: 'calendar.disconnected',
          targetType: 'calendar_connection',
          targetId: row.id,
          ip: ctx.ip ?? null,
          metaJson: { provider: 'google', account: row.accountEmail, revoked, request_id: ctx.requestId ?? null },
        },
      });
    });
    return { disconnected: true, revoked };
  }

  /**
   * A fresh access token for the workspace's connection. What availability and booking
   * will call; nothing stores the token it returns. A grant Google refuses marks the
   * connection `needs_reconnect` once and answers `CALENDAR_RECONNECT_REQUIRED` from then on.
   */
  async accessFor(workspaceId: string): Promise<{ accessToken: string; connectionId: string; calendarId: string | null; calendarTimezone: string | null }> {
    this.assertAvailable();
    const row = await withWorkspace(workspaceId, (db) => db.calendarConnection.findUnique({ where: { tenantId: workspaceId } }));
    if (!row) throw new AppError('CALENDAR_NOT_CONNECTED', 'No calendar is connected.');
    if (row.status !== 'active') throw reconnectRequired();
    let refreshToken: string;
    try {
      refreshToken = await this.tokens.open(workspaceId, row.refreshTokenJson);
    } catch (error) {
      // The master could not be asked (KMS throttled, timed out, denied): the token may be fine.
      if (!(error instanceof EnvelopeUnreadable)) {
        this.log.warn(`calendar connection ${row.id}: the token could not be opened right now (${error instanceof Error ? error.name : 'unknown error'})`);
        throw unreachable();
      }
      // The envelope does not open under this environment's master: as good as no grant.
      this.log.error(`calendar connection ${row.id} holds a token that does not decrypt`);
      await this.markReconnect(workspaceId, row.id, 'undecryptable');
      throw reconnectRequired();
    }
    try {
      const { accessToken } = await this.google.refresh(refreshToken);
      return { accessToken, connectionId: row.id, calendarId: row.calendarId, calendarTimezone: row.calendarTimezone };
    } catch (error) {
      if (error instanceof GoogleGrantRevoked) {
        await this.markReconnect(workspaceId, row.id, 'grant_refused');
        throw reconnectRequired();
      }
      throw unreachable();
    }
  }

  /**
   * Runs `work` against the workspace's chosen calendar. No calendar chosen is
   * `CALENDAR_NOT_SELECTED`; Google's refusals are read by `readingGoogle`.
   */
  async withCalendar<T>(workspaceId: string, work: (access: CalendarAccess) => Promise<T>): Promise<T> {
    const found = await this.accessFor(workspaceId);
    if (!found.calendarId) throw new AppError('CALENDAR_NOT_SELECTED', 'Choose the calendar appointments go into.');
    const access: CalendarAccess = { workspaceId, accessToken: found.accessToken, connectionId: found.connectionId, calendarId: found.calendarId };
    return this.readingGoogle(access, () => work(access));
  }

  /**
   * Reads Google's refusals the way every calendar route does: a refused grant marks the
   * connection once and is `CALENDAR_RECONNECT_REQUIRED`, a calendar that is gone is
   * `CALENDAR_NOT_SELECTED`, an outage is `UPSTREAM_UNAVAILABLE`. Anything else `work`
   * throws is the caller's to read.
   */
  async readingGoogle<T>(access: CalendarAccess, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof GoogleGrantRevoked) {
        await this.markReconnect(access.workspaceId, access.connectionId, 'grant_refused');
        throw reconnectRequired();
      }
      if (error instanceof GoogleCalendarMissing) throw new AppError('CALENDAR_NOT_SELECTED', 'The chosen calendar is no longer available. Choose a calendar again.');
      if (error instanceof GoogleUnavailable) throw unreachable();
      throw error;
    }
  }

  private async ownedCalendars(ctx: WorkspaceContext): Promise<{ calendars: GoogleCalendar[]; connectionId: string; selectedId: string | null }> {
    const access = await this.accessFor(ctx.workspaceId);
    try {
      return { calendars: await this.google.listOwnedCalendars(access.accessToken), connectionId: access.connectionId, selectedId: access.calendarId };
    } catch (error) {
      if (error instanceof GoogleGrantRevoked) {
        await this.markReconnect(ctx.workspaceId, access.connectionId, 'grant_refused');
        throw reconnectRequired();
      }
      throw unreachable();
    }
  }

  private async markReconnect(workspaceId: string, connectionId: string, reason: string): Promise<void> {
    await withWorkspace(workspaceId, async (db) => {
      const { count } = await db.calendarConnection.updateMany({ where: { id: connectionId, tenantId: workspaceId, status: 'active' }, data: { status: 'needs_reconnect' } });
      if (count === 0) return;
      await db.auditLog.create({
        data: { tenantId: workspaceId, actorUserId: null, action: 'calendar.reconnect_required', targetType: 'calendar_connection', targetId: connectionId, ip: null, metaJson: { provider: 'google', reason } },
      });
    });
  }

  /** The state's owner, exactly once: of two redirects carrying the same state only one deletes the key. */
  private async consumeState(state: string | undefined): Promise<ConnectState | null> {
    if (!state || !/^[A-Za-z0-9_-]{20,128}$/.test(state)) return null;
    const key = redisKeys.calendarConnectState(state);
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

  private async abandon(grant: IssuedGrant, outcome: CalendarReturnOutcome, why: string): Promise<CalendarReturnOutcome> {
    // `why` is ours or an Error message of ours; the gateway's errors never carry a response body.
    this.log.warn(`calendar connection not completed (${outcome}): ${why}`);
    if (!grant.token) return outcome;
    if (await this.mayRevoke(grant)) await this.google.revoke(grant.token);
    else this.log.warn('the grant of the failed attempt was left at Google: it may be the one the working connection uses');
    return outcome;
  }

  /**
   * Revoking any token ends the account's whole grant, the stored refresh token included.
   * So a failed attempt is revoked only when that cannot hurt: the workspace has no working
   * connection, or the attempt is known to be a different account. The row is read now, not
   * taken from earlier in the callback: another callback may have stored one meanwhile.
   */
  private async mayRevoke(grant: IssuedGrant): Promise<boolean> {
    let current: { accountEmail: string | null; status: string } | null;
    try {
      current = await withWorkspace(grant.workspaceId, (db) => db.calendarConnection.findUnique({ where: { tenantId: grant.workspaceId }, select: { accountEmail: true, status: true } }));
    } catch {
      return false;
    }
    if (!current || current.status !== 'active') return true;
    const account = grant.account !== undefined ? grant.account : grant.accessToken ? await this.google.accountEmail(grant.accessToken) : null;
    return account !== null && current.accountEmail !== null && !sameAddress(account, current.accountEmail);
  }

  private async openQuietly(workspaceId: string, stored: unknown): Promise<string | null> {
    try {
      return await this.tokens.open(workspaceId, stored);
    } catch {
      return null;
    }
  }
}

function reconnectRequired(): AppError {
  return new AppError('CALENDAR_RECONNECT_REQUIRED', 'The calendar account stopped accepting our access. Connect it again.');
}

function unreachable(): AppError {
  return new AppError('UPSTREAM_UNAVAILABLE', 'We could not reach the calendar. Please try again in a moment.');
}

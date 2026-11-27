import { Injectable } from '@nestjs/common';
import { GOOGLE_CALENDAR_SCOPES } from '@portal/schemas';
import { GoogleConfig } from './google.config';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const CALENDAR_LIST_URL = 'https://www.googleapis.com/calendar/v3/users/me/calendarList';

/** One request to Google never holds a customer's request longer than this. */
export const GOOGLE_TIMEOUT_MS = 8_000;
const CALENDAR_PAGE_SIZE = 250;
const CALENDAR_MAX_PAGES = 4;

/**
 * Google refused the grant itself: the refresh token was revoked, expired (7 days for an
 * app in testing) or the account is gone. Retrying cannot help; the owner connects again.
 */
export class GoogleGrantRevoked extends Error {
  constructor() {
    super('the calendar account refused the stored grant');
  }
}

/** Google did not give a usable answer: a timeout, a 5xx, a 429, a body we cannot read. Never carries the body. */
export class GoogleUnavailable extends Error {
  constructor(
    readonly step: string,
    readonly status: number | null,
  ) {
    super(`google ${step} failed${status === null ? '' : ` with HTTP ${status}`}`);
  }
}

export interface GoogleTokens {
  accessToken: string;
  /** Present on the code exchange when Google issued one; never on a refresh. */
  refreshToken: string | null;
  /** Space-separated, as Google answers it. What was actually granted, not what was asked. */
  scope: string;
}

export interface GoogleCalendar {
  id: string;
  name: string;
  primary: boolean;
  timezone: string | null;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The only code that talks to Google (ADR 0051), as `RetellGateway` is for the voice
 * platform. Plain HTTPS: three endpoints do not earn an SDK. Tokens go out in a form body
 * or an Authorization header, never in a URL, and no error carries a response body.
 */
@Injectable()
export class GoogleCalendarGateway {
  /** A seam for the unit tests. */
  protected fetch: FetchLike = (input, init) => fetch(input, init);

  constructor(private readonly config: GoogleConfig) {}

  get configured(): boolean {
    return this.config.configured;
  }

  /**
   * Where the owner is sent. `access_type=offline` + `prompt=consent` is what makes Google
   * issue a refresh token every time, including on a reconnect of an account that already
   * granted us access.
   */
  authUrl(state: string): string {
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: 'code',
      scope: GOOGLE_CALENDAR_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      state,
    }).toString();
    return url.toString();
  }

  async exchangeCode(code: string): Promise<GoogleTokens> {
    return this.token('exchange', { grant_type: 'authorization_code', code, redirect_uri: this.config.redirectUri });
  }

  /** A fresh access token (about an hour). Throws `GoogleGrantRevoked` when the grant is gone. */
  async refresh(refreshToken: string): Promise<GoogleTokens> {
    return this.token('refresh', { grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  private async token(step: 'exchange' | 'refresh', params: Record<string, string>): Promise<GoogleTokens> {
    const res = await this.send(step, TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: this.config.clientId, client_secret: this.config.clientSecret }).toString(),
    });
    const body = await json(res);
    if (!res.ok) {
      // `invalid_grant` is the one answer that means "this grant is finished".
      if (res.status === 400 && body?.error === 'invalid_grant') throw new GoogleGrantRevoked();
      throw new GoogleUnavailable(step, res.status);
    }
    if (typeof body?.access_token !== 'string' || !body.access_token) throw new GoogleUnavailable(step, res.status);
    return {
      accessToken: body.access_token,
      refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
      scope: typeof body.scope === 'string' ? body.scope : '',
    };
  }

  /**
   * The calendars the account owns: with `calendar.events.owned` those are the only ones
   * an event can be created on. Deleted entries are left out; hidden ones are kept, since
   * a business may hide its booking calendar from its own sidebar.
   */
  async listOwnedCalendars(accessToken: string): Promise<GoogleCalendar[]> {
    const out: GoogleCalendar[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < CALENDAR_MAX_PAGES; page++) {
      const url = new URL(CALENDAR_LIST_URL);
      url.searchParams.set('minAccessRole', 'owner');
      url.searchParams.set('maxResults', String(CALENDAR_PAGE_SIZE));
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const res = await this.send('calendar-list', url.toString(), { headers: { authorization: `Bearer ${accessToken}` } });
      if (res.status === 401) throw new GoogleGrantRevoked();
      const body = await json(res);
      if (!res.ok || !Array.isArray(body?.items)) throw new GoogleUnavailable('calendar-list', res.status);
      for (const item of body.items as Record<string, unknown>[]) {
        if (typeof item.id !== 'string' || !item.id || item.deleted === true) continue;
        const name = [item.summaryOverride, item.summary].find((v): v is string => typeof v === 'string' && v.trim() !== '');
        out.push({ id: item.id, name: name?.trim() ?? item.id, primary: item.primary === true, timezone: typeof item.timeZone === 'string' && item.timeZone ? item.timeZone : null });
      }
      pageToken = typeof body.nextPageToken === 'string' && body.nextPageToken ? body.nextPageToken : undefined;
      if (!pageToken) break;
    }
    return out;
  }

  /**
   * The address of the account behind an access token: the id of its primary calendar,
   * asked for by name. The list's `primary` flag says the same, but only on the pages
   * `listOwnedCalendars` walked. Null when Google gives no usable answer; never throws.
   */
  async accountEmail(accessToken: string): Promise<string | null> {
    try {
      const res = await this.send('calendar-primary', `${CALENDAR_LIST_URL}/primary`, { headers: { authorization: `Bearer ${accessToken}` } });
      const body = await json(res);
      return res.ok && typeof body?.id === 'string' && body.id ? body.id : null;
    } catch {
      return null;
    }
  }

  /**
   * Ends the grant at Google. Revoking any token of a grant ends the whole grant for this
   * account and client, so it is called only when the account is really being let go.
   * True = nothing of the grant is left at Google: it was ended now, or Google already had
   * no such token (`invalid_token`: expired, or removed by the owner). False = Google
   * could not be told.
   */
  async revoke(token: string): Promise<boolean> {
    try {
      const res = await this.send('revoke', REVOKE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
      });
      if (res.ok) return true;
      return res.status === 400 && (await json(res))?.error === 'invalid_token';
    } catch {
      return false;
    }
  }

  private async send(step: string, url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
    } catch {
      throw new GoogleUnavailable(step, null);
    }
  }
}

async function json(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

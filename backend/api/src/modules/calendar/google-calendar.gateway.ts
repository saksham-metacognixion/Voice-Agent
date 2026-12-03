import { Injectable } from '@nestjs/common';
import { GOOGLE_CALENDAR_SCOPES } from '@portal/schemas';
import { GoogleConfig } from './google.config';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const CALENDAR_LIST_URL = 'https://www.googleapis.com/calendar/v3/users/me/calendarList';
const FREE_BUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const eventsUrl = (calendarId: string) => `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;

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

/** The calendar is not there for this account any more: deleted, or no longer one it owns. */
export class GoogleCalendarMissing extends Error {
  constructor() {
    super('the chosen calendar is not available to the account');
  }
}

/** Google answered and refused the request itself (a 4xx that is not about the grant or the calendar). Never carries the body. */
export class GoogleRejected extends Error {
  constructor(
    readonly step: string,
    readonly status: number,
  ) {
    super(`google ${step} was refused with HTTP ${status}`);
  }
}

/** A stretch the calendar reports as taken. */
export interface GoogleBusy {
  start: Date;
  end: Date;
}

export interface GoogleEventInput {
  /** Ours, chosen before the request: 5 to 1024 characters of 0-9 and a-v. Sending it twice creates one event. */
  id: string;
  summary: string;
  description: string;
  start: Date;
  end: Date;
  timeZone: string;
  /** Invited, and emailed by Google, when given. */
  attendeeEmail?: string | null;
}

export interface GoogleEventRef {
  /** Null when Google did not say (an event that already existed under our id). */
  link: string | null;
}

export interface GoogleEvent extends GoogleEventRef {
  /** Where the event is now: the business may have moved it. Null for an all-day event or a time we cannot read. */
  start: Date | null;
  end: Date | null;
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
   * When the calendar is taken between `from` and `to`. Needs `calendar.freebusy` only:
   * it says when, never what.
   */
  async freeBusy(accessToken: string, calendarId: string, from: Date, to: Date, timeoutMs = GOOGLE_TIMEOUT_MS): Promise<GoogleBusy[]> {
    const res = await this.send(
      'free-busy',
      FREE_BUSY_URL,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: calendarId }] }),
      },
      timeoutMs,
    );
    const body = await json(res);
    if (!res.ok) throw refusal('free-busy', res.status, body);
    const entry = (body?.calendars as Record<string, { busy?: unknown; errors?: unknown }> | undefined)?.[calendarId];
    if (!entry) throw new GoogleCalendarMissing();
    // Google answers 200 with a per-calendar error. Only `notFound` says the calendar is
    // gone; a quota or an internal error there is an outage, and nothing for the customer to fix.
    const reasons = Array.isArray(entry.errors) ? (entry.errors as { reason?: unknown }[]).map((e) => String(e?.reason ?? '')) : [];
    if (reasons.includes('notFound')) throw new GoogleCalendarMissing();
    if (reasons.length > 0) throw new GoogleUnavailable('free-busy', res.status);
    if (!Array.isArray(entry.busy)) throw new GoogleUnavailable('free-busy', res.status);
    const out: GoogleBusy[] = [];
    for (const item of entry.busy as Record<string, unknown>[]) {
      const start = new Date(String(item.start));
      const end = new Date(String(item.end));
      // A block we cannot read must not turn into free time.
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new GoogleUnavailable('free-busy', res.status);
      out.push({ start, end });
    }
    return out;
  }

  /**
   * Creates the event under an id of ours. Google answers 409 to an id it already holds,
   * which is the same success: the first request did arrive. `GoogleUnavailable` here
   * means the outcome is unknown, and `eventExists` is how it is found out.
   */
  async insertEvent(accessToken: string, calendarId: string, event: GoogleEventInput, timeoutMs = GOOGLE_TIMEOUT_MS): Promise<GoogleEventRef> {
    const url = new URL(eventsUrl(calendarId));
    url.searchParams.set('sendUpdates', event.attendeeEmail ? 'all' : 'none');
    const res = await this.send(
      'event-insert',
      url.toString(),
      {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          id: event.id,
          summary: event.summary,
          description: event.description,
          start: { dateTime: event.start.toISOString(), timeZone: event.timeZone },
          end: { dateTime: event.end.toISOString(), timeZone: event.timeZone },
          ...(event.attendeeEmail ? { attendees: [{ email: event.attendeeEmail }] } : {}),
        }),
      },
      timeoutMs,
    );
    if (res.status === 409) return { link: null };
    const body = await json(res);
    if (!res.ok) throw refusal('event-insert', res.status, body);
    return { link: typeof body?.htmlLink === 'string' && body.htmlLink ? body.htmlLink : null };
  }

  /**
   * The live event the calendar holds under this id, with the time it is at now. Null =
   * there is none: never created, or deleted since (Google keeps a deleted event as
   * `cancelled`). Google answers the same 404 for an event that is not there and for a
   * calendar that is not there, so a 404 is believed only once the calendar itself
   * answers: a calendar that is gone is `GoogleCalendarMissing`, never "no event".
   */
  async eventExists(accessToken: string, calendarId: string, eventId: string, timeoutMs = GOOGLE_TIMEOUT_MS): Promise<GoogleEvent | null> {
    const res = await this.send('event-get', `${eventsUrl(calendarId)}/${encodeURIComponent(eventId)}`, { headers: { authorization: `Bearer ${accessToken}` } }, timeoutMs);
    if (res.status === 404 || res.status === 410) {
      await this.assertCalendarThere(accessToken, calendarId, timeoutMs);
      return null;
    }
    const body = await json(res);
    if (!res.ok) throw refusal('event-get', res.status, body);
    if (body?.status === 'cancelled') return null;
    const start = eventInstant(body?.start);
    const end = eventInstant(body?.end);
    const timed = start !== null && end !== null && end.getTime() > start.getTime();
    return { link: typeof body?.htmlLink === 'string' && body.htmlLink ? body.htmlLink : null, start: timed ? start : null, end: timed ? end : null };
  }

  /**
   * Puts one guest on an event of ours and has Google email them the invitation. The guest
   * list is replaced, so a corrected address takes the place of the first one. False = the
   * event is not there any more (the business deleted it), and nobody was invited.
   */
  async inviteGuest(accessToken: string, calendarId: string, eventId: string, guest: { email: string; description: string }, timeoutMs = GOOGLE_TIMEOUT_MS): Promise<boolean> {
    const url = new URL(`${eventsUrl(calendarId)}/${encodeURIComponent(eventId)}`);
    url.searchParams.set('sendUpdates', 'all');
    const res = await this.send(
      'event-invite',
      url.toString(),
      {
        method: 'PATCH',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ attendees: [{ email: guest.email }], description: guest.description }),
      },
      timeoutMs,
    );
    if (res.status === 404 || res.status === 410) return false;
    const body = await json(res);
    if (!res.ok) throw refusal('event-invite', res.status, body);
    return body?.status !== 'cancelled';
  }

  /** Throws `GoogleCalendarMissing` when the account's calendar list no longer holds the calendar. */
  private async assertCalendarThere(accessToken: string, calendarId: string, timeoutMs: number): Promise<void> {
    const res = await this.send('calendar-get', `${CALENDAR_LIST_URL}/${encodeURIComponent(calendarId)}`, { headers: { authorization: `Bearer ${accessToken}` } }, timeoutMs);
    const body = await json(res);
    if (!res.ok) throw refusal('calendar-get', res.status, body);
    if (body?.deleted === true) throw new GoogleCalendarMissing();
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

  private async send(step: string, url: string, init: RequestInit, timeoutMs = GOOGLE_TIMEOUT_MS): Promise<Response> {
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new GoogleUnavailable(step, null);
    }
  }
}

/**
 * What a failed Calendar API answer means. Google reports a quota as 403 with a
 * `rateLimitExceeded` reason as well as 429, and that is an outage to us, not a refusal.
 */
function refusal(step: string, status: number, body: Record<string, unknown> | null): Error {
  if (status === 401) return new GoogleGrantRevoked();
  if (status === 404 || status === 410) return new GoogleCalendarMissing();
  const errors = (body?.error as { errors?: { reason?: unknown }[] } | undefined)?.errors;
  const reasons = Array.isArray(errors) ? errors.map((e) => String(e?.reason ?? '')) : [];
  const throttled = status === 429 || (status === 403 && reasons.some((r) => /ratelimit|quota/i.test(r)));
  if (throttled || status >= 500 || status === 408) return new GoogleUnavailable(step, status);
  return new GoogleRejected(step, status);
}

/** An event's `start` or `end` as an instant. Null for an all-day event (`date`, no `dateTime`). */
function eventInstant(value: unknown): Date | null {
  const dateTime = (value as { dateTime?: unknown } | null | undefined)?.dateTime;
  if (typeof dateTime !== 'string') return null;
  const at = new Date(dateTime);
  return Number.isNaN(at.getTime()) ? null : at;
}

async function json(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

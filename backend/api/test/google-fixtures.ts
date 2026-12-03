import { GOOGLE_CALENDAR_SCOPES } from '@portal/schemas';

/*
 * Google, as far as `GoogleCalendarGateway` uses it: the token, revoke, calendarList,
 * freeBusy and events endpoints. Shared by the calendar (ADR 0051) and booking (ADR 0052)
 * suites, which run the real gateway against it.
 */

export interface FakeEvent {
  start: Date;
  end: Date;
  cancelled: boolean;
}

export interface FakeAccount {
  email: string;
  /** Calendars as Google's calendarList would answer them, before `minAccessRole`. */
  calendars: { id: string; summary: string; accessRole: string; primary?: boolean; timeZone?: string; deleted?: boolean; summaryOverride?: string }[];
  /** What the person left ticked on the consent screen. */
  granted: readonly string[];
}

/** Google's token, revoke and calendarList endpoints, as far as the gateway uses them. */
export class FakeGoogle {
  private codes = new Map<string, FakeAccount>();
  private refreshTokens = new Map<string, FakeAccount>();
  private accessTokens = new Map<string, FakeAccount>();
  private n = 0;
  revoked: string[] = [];
  requests: { url: string; body: string; authorization: string | null }[] = [];
  /**
   * Set to make one endpoint answer 500 (`token`, `calendarList`, `primary`, `revoke`,
   * `freeBusy`, `insert`, `eventGet`, `eventPatch`, `calendarGet`). `insertAnswerLost` creates the event and then
   * answers 500: the request arrived and its answer did not.
   */
  down = new Set<string>();
  issueRefreshToken = true;
  /** Events per calendar id: created through the API, or put there by hand with `addByHand`. */
  events = new Map<string, Map<string, FakeEvent>>();
  /** Every event insert that reached Google, in order. */
  inserts: { calendarId: string; sendUpdates: string | null; body: Record<string, unknown> }[] = [];
  /** Every guest added to an existing event, in order. */
  invites: { calendarId: string; eventId: string; sendUpdates: string | null; body: Record<string, unknown> }[] = [];
  /** Held before an insert is answered, to keep one booking in flight while another arrives. */
  insertDelayMs = 0;

  codeFor(account: FakeAccount): string {
    const code = `code-${++this.n}`;
    this.codes.set(code, account);
    return code;
  }

  /** Someone put an event in the calendar themselves. */
  addByHand(calendarId: string, start: string, end: string): void {
    this.eventsOf(calendarId).set(`hand-${++this.n}`, { start: new Date(start), end: new Date(end), cancelled: false });
  }

  /** An event created under an id of ours by a request whose answer never came back. */
  arrive(calendarId: string, eventId: string, start: Date, end: Date): void {
    this.eventsOf(calendarId).set(eventId, { start, end, cancelled: false });
  }

  /** The business deleted an event in its calendar. Google keeps it as cancelled. */
  removeEvent(calendarId: string, eventId: string): void {
    const event = this.eventsOf(calendarId).get(eventId);
    if (event) event.cancelled = true;
  }

  /** The business dragged an event to another time in its calendar. */
  moveEvent(calendarId: string, eventId: string, start: string, end: string): void {
    const event = this.eventsOf(calendarId).get(eventId);
    if (event) Object.assign(event, { start: new Date(start), end: new Date(end) });
  }

  liveEvents(calendarId: string): [string, FakeEvent][] {
    return [...this.eventsOf(calendarId)].filter(([, e]) => !e.cancelled);
  }

  private eventsOf(calendarId: string): Map<string, FakeEvent> {
    let events = this.events.get(calendarId);
    if (!events) this.events.set(calendarId, (events = new Map()));
    return events;
  }

  /** The owner removed our access in their Google account. */
  revokeGrantOf(account: FakeAccount): void {
    for (const [token, owner] of this.refreshTokens) if (owner === account) this.refreshTokens.delete(token);
  }

  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    const authorization = new Headers(init?.headers).get('authorization');
    this.requests.push({ url: input, body, authorization });
    const form = new URLSearchParams(body);
    const answer = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });

    if (url.pathname === '/token') {
      if (this.down.has('token')) return answer(500, { error: 'internal_failure' });
      if (form.get('client_id') !== process.env.GOOGLE_OAUTH_CLIENT_ID || form.get('client_secret') !== process.env.GOOGLE_OAUTH_CLIENT_SECRET) return answer(401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        const account = this.codes.get(form.get('code') ?? '');
        if (!account || form.get('redirect_uri') !== process.env.GOOGLE_OAUTH_REDIRECT_URI) return answer(400, { error: 'invalid_grant' });
        this.codes.delete(form.get('code')!);
        const access = `access-${++this.n}`;
        this.accessTokens.set(access, account);
        const refresh = `refresh-${++this.n}-${account.email}`;
        if (this.issueRefreshToken) this.refreshTokens.set(refresh, account);
        return answer(200, { access_token: access, expires_in: 3599, scope: account.granted.join(' '), token_type: 'Bearer', ...(this.issueRefreshToken ? { refresh_token: refresh } : {}) });
      }
      const account = this.refreshTokens.get(form.get('refresh_token') ?? '');
      if (!account) return answer(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      const access = `access-${++this.n}`;
      this.accessTokens.set(access, account);
      return answer(200, { access_token: access, expires_in: 3599, scope: account.granted.join(' '), token_type: 'Bearer' });
    }

    if (url.pathname === '/revoke') {
      if (this.down.has('revoke')) return answer(500, {});
      const token = form.get('token') ?? '';
      this.revoked.push(token);
      const account = this.refreshTokens.get(token) ?? this.accessTokens.get(token);
      if (!account) return answer(400, { error: 'invalid_token' });
      // Revoking any token ends the whole grant of that account.
      this.revokeGrantOf(account);
      return answer(200, {});
    }

    if (url.pathname === '/calendar/v3/users/me/calendarList/primary') {
      if (this.down.has('primary')) return answer(500, { error: { code: 500 } });
      const account = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!account) return answer(401, { error: { code: 401 } });
      if (!account.granted.includes(GOOGLE_CALENDAR_SCOPES[2]!)) return answer(403, { error: { code: 403 } });
      return answer(200, { kind: 'calendar#calendarListEntry', id: account.email, primary: true });
    }

    const listEntry = /^\/calendar\/v3\/users\/me\/calendarList\/([^/]+)$/.exec(url.pathname);
    if (listEntry) {
      if (this.down.has('calendarGet')) return answer(500, { error: { code: 500 } });
      const account = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!account) return answer(401, { error: { code: 401 } });
      const entry = account.calendars.find((c) => c.id === decodeURIComponent(listEntry[1]!) && !c.deleted);
      return entry ? answer(200, { kind: 'calendar#calendarListEntry', ...entry }) : answer(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } });
    }

    if (url.pathname === '/calendar/v3/users/me/calendarList') {
      if (this.down.has('calendarList')) return answer(500, { error: { code: 500 } });
      const account = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!account) return answer(401, { error: { code: 401 } });
      const owned = account.calendars.filter((c) => url.searchParams.get('minAccessRole') !== 'owner' || c.accessRole === 'owner');
      return answer(200, { kind: 'calendar#calendarList', items: owned });
    }

    if (url.pathname === '/calendar/v3/freeBusy') {
      if (this.down.has('freeBusy')) return answer(500, { error: { code: 500 } });
      const account = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!account) return answer(401, { error: { code: 401 } });
      const asked = JSON.parse(body) as { timeMin: string; timeMax: string; items: { id: string }[] };
      const from = Date.parse(asked.timeMin);
      const to = Date.parse(asked.timeMax);
      const calendars: Record<string, unknown> = {};
      for (const { id } of asked.items) {
        const known = account.calendars.some((c) => c.id === id && !c.deleted);
        calendars[id] = known
          ? {
              busy: this.liveEvents(id)
                .map(([, e]) => e)
                .filter((e) => e.start.getTime() < to && e.end.getTime() > from)
                .sort((x, y) => x.start.getTime() - y.start.getTime())
                .map((e) => ({ start: e.start.toISOString(), end: e.end.toISOString() })),
            }
          : { errors: [{ domain: 'global', reason: 'notFound' }], busy: [] };
      }
      return answer(200, { kind: 'calendar#freeBusy', timeMin: asked.timeMin, timeMax: asked.timeMax, calendars });
    }

    const eventsPath = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(url.pathname);
    if (eventsPath) {
      const calendarId = decodeURIComponent(eventsPath[1]!);
      const account = this.accessTokens.get((authorization ?? '').replace(/^Bearer /, ''));
      if (!account) return answer(401, { error: { code: 401 } });
      const calendar = account.calendars.find((c) => c.id === calendarId && !c.deleted);
      if (!calendar) return answer(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } });

      if (eventsPath[2] && init?.method === 'PATCH') {
        if (this.down.has('eventPatch')) return answer(500, { error: { code: 500 } });
        const eventId = decodeURIComponent(eventsPath[2]);
        const event = this.eventsOf(calendarId).get(eventId);
        if (!event) return answer(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } });
        if (event.cancelled) return answer(200, { id: eventId, status: 'cancelled' });
        this.invites.push({ calendarId, eventId, sendUpdates: url.searchParams.get('sendUpdates'), body: JSON.parse(body) as Record<string, unknown> });
        return answer(200, { id: eventId, status: 'confirmed' });
      }

      if (eventsPath[2]) {
        if (this.down.has('eventGet')) return answer(500, { error: { code: 500 } });
        const event = this.eventsOf(calendarId).get(decodeURIComponent(eventsPath[2]));
        if (!event) return answer(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } });
        return answer(200, {
          id: eventsPath[2],
          status: event.cancelled ? 'cancelled' : 'confirmed',
          htmlLink: `https://calendar.example/event?eid=${eventsPath[2]}`,
          start: { dateTime: event.start.toISOString() },
          end: { dateTime: event.end.toISOString() },
        });
      }

      if (init?.method !== 'POST') return answer(404, {});
      if (this.insertDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.insertDelayMs));
      if (this.down.has('insert')) return answer(500, { error: { code: 500 } });
      if (calendar.accessRole !== 'owner') return answer(403, { error: { code: 403, errors: [{ reason: 'forbidden' }] } });
      const event = JSON.parse(body) as { id?: string; start: { dateTime: string }; end: { dateTime: string } };
      if (typeof event.id !== 'string' || !/^[0-9a-v]{5,1024}$/.test(event.id)) return answer(400, { error: { code: 400, errors: [{ reason: 'invalid' }] } });
      this.inserts.push({ calendarId, sendUpdates: url.searchParams.get('sendUpdates'), body: event as unknown as Record<string, unknown> });
      const events = this.eventsOf(calendarId);
      // An id Google has seen is refused for good, a deleted event's included.
      if (events.has(event.id)) return answer(409, { error: { code: 409, errors: [{ reason: 'duplicate' }] } });
      events.set(event.id, { start: new Date(event.start.dateTime), end: new Date(event.end.dateTime), cancelled: false });
      if (this.down.has('insertAnswerLost')) return answer(500, { error: { code: 500 } });
      return answer(200, { kind: 'calendar#event', id: event.id, status: 'confirmed', htmlLink: `https://calendar.example/event?eid=${event.id}` });
    }
    return answer(404, {});
  };
}

export const account = (email: string, over: Partial<FakeAccount> = {}): FakeAccount => ({
  email,
  granted: GOOGLE_CALENDAR_SCOPES,
  calendars: [
    { id: email, summary: email, accessRole: 'owner', primary: true, timeZone: 'America/Toronto' },
    { id: 'bookings@group.calendar.google.com', summary: 'Bookings', accessRole: 'owner', timeZone: 'America/Vancouver' },
    { id: 'shared@group.calendar.google.com', summary: 'A colleague’s calendar', accessRole: 'writer', timeZone: 'America/Toronto' },
    { id: 'old@group.calendar.google.com', summary: 'Old', accessRole: 'owner', deleted: true },
  ],
  ...over,
});

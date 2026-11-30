import { describe, expect, it } from 'vitest';
import { GoogleCalendarGateway, GoogleCalendarMissing, GoogleGrantRevoked, GoogleRejected, GoogleUnavailable } from './google-calendar.gateway';
import { GoogleConfig } from './google.config';

const config = new GoogleConfig({ APP_ENV: 'dev', GOOGLE_OAUTH_CLIENT_ID: 'id', GOOGLE_OAUTH_CLIENT_SECRET: 'secret' });

function gateway(answer: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const gw = new GoogleCalendarGateway(config);
  const calls: { url: string; init?: RequestInit }[] = [];
  (gw as unknown as { fetch: (url: string, init?: RequestInit) => Promise<Response> }).fetch = async (url, init) => {
    calls.push({ url, init });
    return answer(url, init);
  };
  return { gw, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('GoogleCalendarGateway tokens', () => {
  it('reads a code exchange, and a refresh that carries no refresh token', async () => {
    const { gw, calls } = gateway((_url, init) =>
      String(init?.body).includes('authorization_code') ? json(200, { access_token: 'a1', refresh_token: 'r1', scope: 's1 s2' }) : json(200, { access_token: 'a2', scope: 's1 s2' }),
    );
    expect(await gw.exchangeCode('code')).toEqual({ accessToken: 'a1', refreshToken: 'r1', scope: 's1 s2' });
    expect(await gw.refresh('r1')).toEqual({ accessToken: 'a2', refreshToken: null, scope: 's1 s2' });
    // The secret and the tokens travel in the form body, never in the URL.
    for (const c of calls) expect(c.url).toBe('https://oauth2.googleapis.com/token');
    expect(String(calls[1]!.init?.body)).toContain('refresh_token=r1');
  });

  it('tells a finished grant from an outage', async () => {
    await expect(gateway(() => json(400, { error: 'invalid_grant' })).gw.refresh('r')).rejects.toBeInstanceOf(GoogleGrantRevoked);
    for (const res of [json(400, { error: 'invalid_request' }), json(401, { error: 'invalid_client' }), json(429, {}), json(503, {}), new Response('<html>', { status: 200 }), json(200, { access_token: '' })]) {
      await expect(gateway(() => res).gw.refresh('r')).rejects.toBeInstanceOf(GoogleUnavailable);
    }
    await expect(
      gateway(() => {
        throw new Error('socket hang up');
      }).gw.refresh('r'),
    ).rejects.toBeInstanceOf(GoogleUnavailable);
  });

  it('never carries Google’s body in an error', async () => {
    await expect(gateway(() => json(500, { error_description: 'secret detail' })).gw.refresh('r')).rejects.toThrow(/^google refresh failed with HTTP 500$/);
  });
});

describe('GoogleCalendarGateway calendars', () => {
  it('asks for owned calendars only, follows pages, skips deleted, prefers the person’s own name for a calendar', async () => {
    const { gw, calls } = gateway((url) =>
      new URL(url).searchParams.get('pageToken')
        ? json(200, { items: [{ id: 'c3', summary: 'Third' }] })
        : json(200, {
            nextPageToken: 'p2',
            items: [
              { id: 'me@example.test', summary: 'me@example.test', primary: true, timeZone: 'America/Toronto' },
              { id: 'c2', summary: 'Team', summaryOverride: 'Bookings', timeZone: '' },
              { id: 'gone', summary: 'Gone', deleted: true },
              { summary: 'no id' },
            ],
          }),
    );
    expect(await gw.listOwnedCalendars('access')).toEqual([
      { id: 'me@example.test', name: 'me@example.test', primary: true, timezone: 'America/Toronto' },
      { id: 'c2', name: 'Bookings', primary: false, timezone: null },
      { id: 'c3', name: 'Third', primary: false, timezone: null },
    ]);
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]!.url).searchParams.get('minAccessRole')).toBe('owner');
    expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe('Bearer access');
    expect(calls[0]!.url).not.toContain('access');
  });

  it('reads a 401 as a finished grant and anything else as an outage', async () => {
    await expect(gateway(() => json(401, {})).gw.listOwnedCalendars('a')).rejects.toBeInstanceOf(GoogleGrantRevoked);
    await expect(gateway(() => json(403, {})).gw.listOwnedCalendars('a')).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(gateway(() => json(200, { items: 'nope' })).gw.listOwnedCalendars('a')).rejects.toBeInstanceOf(GoogleUnavailable);
  });
});

describe('GoogleCalendarGateway.revoke', () => {
  it('answers whether Google was told, and never throws', async () => {
    expect(await gateway(() => json(200, {})).gw.revoke('t')).toBe(true);
    // Google already had no such token: nothing of the grant is left there.
    expect(await gateway(() => json(400, { error: 'invalid_token' })).gw.revoke('t')).toBe(true);
    expect(await gateway(() => json(400, { error: 'invalid_request' })).gw.revoke('t')).toBe(false);
    expect(await gateway(() => json(503, {})).gw.revoke('t')).toBe(false);
    expect(
      await gateway(() => {
        throw new Error('down');
      }).gw.revoke('t'),
    ).toBe(false);
  });
});

describe('GoogleCalendarGateway free/busy', () => {
  const from = new Date('2026-12-07T14:00:00Z');
  const to = new Date('2026-12-07T22:00:00Z');

  it('asks for one calendar between two instants, the token in a header, and reads the busy blocks', async () => {
    const { gw, calls } = gateway(() => json(200, { calendars: { 'cal@x': { busy: [{ start: '2026-12-07T15:00:00Z', end: '2026-12-07T15:30:00-00:00' }] } } }));
    expect(await gw.freeBusy('access-1', 'cal@x', from, to)).toEqual([{ start: new Date('2026-12-07T15:00:00Z'), end: new Date('2026-12-07T15:30:00Z') }]);
    expect(calls[0]!.url).toBe('https://www.googleapis.com/calendar/v3/freeBusy');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: 'cal@x' }] });
    expect(new Headers(calls[0]!.init?.headers).get('authorization')).toBe('Bearer access-1');
    expect(await gateway(() => json(200, { calendars: { 'cal@x': { busy: [] } } })).gw.freeBusy('a', 'cal@x', from, to)).toEqual([]);
  });

  it('never reads an answer it cannot trust as free time', async () => {
    // Google answers 200 with a per-calendar error for one it will not read.
    await expect(gateway(() => json(200, { calendars: { 'cal@x': { errors: [{ reason: 'notFound' }], busy: [] } } })).gw.freeBusy('a', 'cal@x', from, to)).rejects.toBeInstanceOf(GoogleCalendarMissing);
    await expect(gateway(() => json(200, { calendars: {} })).gw.freeBusy('a', 'cal@x', from, to)).rejects.toBeInstanceOf(GoogleCalendarMissing);
    // A per-calendar error that is not "not found" is an outage, not a calendar to choose again.
    await expect(gateway(() => json(200, { calendars: { 'cal@x': { errors: [{ reason: 'rateLimitExceeded' }], busy: [] } } })).gw.freeBusy('a', 'cal@x', from, to)).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(gateway(() => json(200, { calendars: { 'cal@x': { errors: [{ reason: 'internalError' }], busy: [] } } })).gw.freeBusy('a', 'cal@x', from, to)).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(gateway(() => json(200, { calendars: { 'cal@x': {} } })).gw.freeBusy('a', 'cal@x', from, to)).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(gateway(() => json(200, { calendars: { 'cal@x': { busy: [{ start: 'soon', end: 'later' }] } } })).gw.freeBusy('a', 'cal@x', from, to)).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(gateway(() => new Response('<html>', { status: 200 })).gw.freeBusy('a', 'cal@x', from, to)).rejects.toBeInstanceOf(GoogleCalendarMissing);
  });

  it('tells a finished grant, an outage, a quota and a refusal apart', async () => {
    const failing = (res: Response) => gateway(() => res).gw.freeBusy('a', 'cal@x', from, to);
    await expect(failing(json(401, {}))).rejects.toBeInstanceOf(GoogleGrantRevoked);
    await expect(failing(json(503, {}))).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(failing(json(429, {}))).rejects.toBeInstanceOf(GoogleUnavailable);
    // A quota arrives as 403 too; that is an outage to us, not a refusal.
    await expect(failing(json(403, { error: { errors: [{ reason: 'rateLimitExceeded' }] } }))).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(failing(json(403, { error: { errors: [{ reason: 'forbidden' }] } }))).rejects.toBeInstanceOf(GoogleRejected);
    await expect(failing(json(400, {}))).rejects.toBeInstanceOf(GoogleRejected);
  });
});

describe('GoogleCalendarGateway events', () => {
  const event = { id: '0123456789abcdef0123456789abcdef', summary: 'Appointment with Dana', description: 'Phone: +14165550123', start: new Date('2026-12-07T14:00:00Z'), end: new Date('2026-12-07T14:30:00Z'), timeZone: 'America/Toronto' };

  it('creates the event under our id in the chosen calendar, inviting only when there is an address', async () => {
    const { gw, calls } = gateway(() => json(200, { id: event.id, htmlLink: 'https://calendar.example/e' }));
    expect(await gw.insertEvent('access-1', 'book ings@group.calendar.google.com', { ...event, attendeeEmail: 'dana@example.test' })).toEqual({ link: 'https://calendar.example/e' });
    expect(calls[0]!.url).toBe('https://www.googleapis.com/calendar/v3/calendars/book%20ings%40group.calendar.google.com/events?sendUpdates=all');
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      id: event.id,
      summary: event.summary,
      description: event.description,
      start: { dateTime: '2026-12-07T14:00:00.000Z', timeZone: 'America/Toronto' },
      end: { dateTime: '2026-12-07T14:30:00.000Z', timeZone: 'America/Toronto' },
      attendees: [{ email: 'dana@example.test' }],
    });
    await gw.insertEvent('access-1', 'cal@x', event);
    expect(calls[1]!.url).toContain('sendUpdates=none');
    expect(JSON.parse(String(calls[1]!.init?.body))).not.toHaveProperty('attendees');
    for (const c of calls) expect(c.url).not.toContain('access-1');
  });

  it('takes "this id already exists" as the event having been created', async () => {
    expect(await gateway(() => json(409, { error: { errors: [{ reason: 'duplicate' }] } })).gw.insertEvent('a', 'cal@x', event)).toEqual({ link: null });
  });

  it('reports an insert it cannot vouch for as unavailable, and a refusal as a refusal', async () => {
    const failing = (res: Response) => gateway(() => res).gw.insertEvent('a', 'cal@x', event);
    await expect(failing(json(500, {}))).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(
      gateway(() => {
        throw new Error('timeout');
      }).gw.insertEvent('a', 'cal@x', event),
    ).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(failing(json(401, {}))).rejects.toBeInstanceOf(GoogleGrantRevoked);
    await expect(failing(json(404, {}))).rejects.toBeInstanceOf(GoogleCalendarMissing);
    await expect(failing(json(403, { error: { errors: [{ reason: 'forbiddenForNonOrganizer' }] } }))).rejects.toBeInstanceOf(GoogleRejected);
    await expect(failing(json(400, {}))).rejects.toBeInstanceOf(GoogleRejected);
  });

  it('says whether the calendar holds a live event under an id, and where it is now', async () => {
    const { gw, calls } = gateway(() =>
      json(200, { id: event.id, status: 'confirmed', htmlLink: 'https://calendar.example/e', start: { dateTime: '2026-12-07T09:00:00-05:00' }, end: { dateTime: '2026-12-07T09:30:00-05:00' } }),
    );
    expect(await gw.eventExists('a', 'cal@x', event.id)).toEqual({ link: 'https://calendar.example/e', start: new Date('2026-12-07T14:00:00Z'), end: new Date('2026-12-07T14:30:00Z') });
    expect(calls[0]!.url).toBe(`https://www.googleapis.com/calendar/v3/calendars/cal%40x/events/${event.id}`);
    // An all-day event has no time we can compare.
    expect(await gateway(() => json(200, { id: event.id, status: 'confirmed', start: { date: '2026-12-07' }, end: { date: '2026-12-08' } })).gw.eventExists('a', 'cal@x', event.id)).toEqual({ link: null, start: null, end: null });
    // Deleted by the business: Google keeps it, as cancelled.
    expect(await gateway(() => json(200, { id: event.id, status: 'cancelled' })).gw.eventExists('a', 'cal@x', event.id)).toBeNull();
    // No answer is not "no event".
    await expect(gateway(() => json(503, {})).gw.eventExists('a', 'cal@x', event.id)).rejects.toBeInstanceOf(GoogleUnavailable);
    await expect(gateway(() => json(401, {})).gw.eventExists('a', 'cal@x', event.id)).rejects.toBeInstanceOf(GoogleGrantRevoked);
  });

  it('believes "no such event" only from a calendar that is still there', async () => {
    const onlyEvents = (status: number, calendar: Response) => gateway((url) => (url.includes('/events/') ? json(status, {}) : calendar));
    const there = onlyEvents(404, json(200, { id: 'cal@x' }));
    expect(await there.gw.eventExists('a', 'cal@x', event.id)).toBeNull();
    expect(there.calls[1]!.url).toBe('https://www.googleapis.com/calendar/v3/users/me/calendarList/cal%40x');
    expect(await onlyEvents(410, json(200, { id: 'cal@x' })).gw.eventExists('a', 'cal@x', event.id)).toBeNull();
    // The same 404, from a calendar that is gone: not an answer about the event.
    await expect(onlyEvents(404, json(404, {})).gw.eventExists('a', 'cal@x', event.id)).rejects.toBeInstanceOf(GoogleCalendarMissing);
    await expect(onlyEvents(404, json(200, { id: 'cal@x', deleted: true })).gw.eventExists('a', 'cal@x', event.id)).rejects.toBeInstanceOf(GoogleCalendarMissing);
    await expect(onlyEvents(404, json(503, {})).gw.eventExists('a', 'cal@x', event.id)).rejects.toBeInstanceOf(GoogleUnavailable);
  });
});

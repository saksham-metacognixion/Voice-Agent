import { describe, expect, it } from 'vitest';
import { GoogleCalendarGateway, GoogleGrantRevoked, GoogleUnavailable } from './google-calendar.gateway';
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

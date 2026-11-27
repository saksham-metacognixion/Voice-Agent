import type { CalendarListItem, CalendarOverview } from '@portal/schemas';
import { describe, expect, it } from 'vitest';
import { calendarReturn, calendarTabState, initialCalendarChoice, sortCalendars } from './calendar-view';

const connection = {
  provider: 'google' as const,
  account_email: 'owner@example.test',
  status: 'active' as const,
  calendar: null,
  connected_at: '2026-11-27T05:11:19.314Z',
  connected_by: 'Dana',
};
const overview = (over: Partial<CalendarOverview> = {}): CalendarOverview => ({ available: true, connection: null, ...over });
const item = (id: string, over: Partial<CalendarListItem> = {}): CalendarListItem => ({ id, name: id, timezone: null, primary: false, selected: false, ...over });

describe('calendarTabState', () => {
  it('offers a connection only where this environment can make one', () => {
    expect(calendarTabState(overview())).toBe('not_connected');
    expect(calendarTabState(overview({ available: false }))).toBe('unavailable');
  });

  it('asks for a calendar after connecting, and is ready once one is chosen', () => {
    expect(calendarTabState(overview({ connection }))).toBe('choose');
    expect(calendarTabState(overview({ connection: { ...connection, calendar: { id: 'c', name: 'Bookings', timezone: null } } }))).toBe('ready');
  });

  it('puts a refused grant before everything else, even with a calendar chosen', () => {
    const refused = { ...connection, status: 'needs_reconnect' as const, calendar: { id: 'c', name: 'Bookings', timezone: null } };
    expect(calendarTabState(overview({ connection: refused }))).toBe('needs_reconnect');
  });

  it('still shows a stored connection where the client is missing, so it can be disconnected', () => {
    expect(calendarTabState(overview({ available: false, connection }))).toBe('choose');
  });
});

describe('calendarReturn', () => {
  it('reads the five outcomes the API redirects with', () => {
    for (const outcome of ['connected', 'denied', 'scopes_missing', 'expired', 'failed'] as const) expect(calendarReturn(outcome)).toBe(outcome);
  });

  it('ignores anything else', () => {
    for (const value of [null, '', 'CONNECTED', 'ok', '<script>']) expect(calendarReturn(value)).toBeNull();
  });
});

describe('initialCalendarChoice', () => {
  it('starts on the chosen calendar, else the main one, else the first', () => {
    expect(initialCalendarChoice([item('a'), item('b', { primary: true }), item('c', { selected: true })])).toBe('c');
    expect(initialCalendarChoice([item('a'), item('b', { primary: true })])).toBe('b');
    expect(initialCalendarChoice([item('a'), item('b')])).toBe('a');
    expect(initialCalendarChoice([])).toBeNull();
  });
});

describe('sortCalendars', () => {
  it('lists the main calendar first, then by name, without changing the input', () => {
    const input = [item('z'), item('b'), item('m', { primary: true })];
    expect(sortCalendars(input).map((c) => c.id)).toEqual(['m', 'b', 'z']);
    expect(input.map((c) => c.id)).toEqual(['z', 'b', 'm']);
  });
});

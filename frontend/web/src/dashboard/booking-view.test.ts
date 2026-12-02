import type { AvailabilityResponse, BookingSettings, CalendarOverview } from '@portal/schemas';
import { describe, expect, it } from 'vitest';
import { BUFFER_OPTIONS, LENGTH_OPTIONS, bookingFormProblem, callBookingReason, calendarZoneMismatch, durationParts, freeDays, freeTimesReadiness, optionsWith, startsPreview } from './booking-view';

const settings = (over: Partial<BookingSettings> = {}): BookingSettings => ({
  appointment_minutes: 30,
  buffer_before_minutes: 0,
  buffer_after_minutes: 0,
  min_notice_minutes: 60,
  max_days_ahead: 30,
  hours: { days: { mon: [{ open: '09:00', close: '17:00' }] }, closed_dates: [] },
  ...over,
});

describe('optionsWith', () => {
  it('keeps the offered list, and adds a saved value that is not on it in order', () => {
    expect(optionsWith(LENGTH_OPTIONS, 30)).toEqual([...LENGTH_OPTIONS]);
    expect(optionsWith(LENGTH_OPTIONS, 25)).toEqual([15, 20, 25, 30, 45, 60, 90, 120]);
    expect(optionsWith(BUFFER_OPTIONS, 120).at(-1)).toBe(120);
  });
});

describe('durationParts', () => {
  it('words minutes, whole hours, hours with minutes and whole days', () => {
    expect(durationParts(0)).toEqual({ unit: 'minutes', n: 0 });
    expect(durationParts(45)).toEqual({ unit: 'minutes', n: 45 });
    expect(durationParts(60)).toEqual({ unit: 'hours', n: 1 });
    expect(durationParts(90)).toEqual({ unit: 'hoursMinutes', h: 1, m: 30 });
    expect(durationParts(240)).toEqual({ unit: 'hours', n: 4 });
    expect(durationParts(1440)).toEqual({ unit: 'days', n: 1 });
    expect(durationParts(2880)).toEqual({ unit: 'days', n: 2 });
    expect(durationParts(1500)).toEqual({ unit: 'hours', n: 25 });
  });
});

describe('bookingFormProblem', () => {
  it('is null for settings the API would accept', () => {
    expect(bookingFormProblem(settings())).toBeNull();
  });
  it('names the reason a save would be refused', () => {
    expect(bookingFormProblem(settings({ hours: { days: {}, closed_dates: [] } }))).toBe('no_hours');
    expect(bookingFormProblem(settings({ appointment_minutes: 120, hours: { days: { mon: [{ open: '09:00', close: '10:00' }] }, closed_dates: [] } }))).toBe('short');
    expect(bookingFormProblem(settings({ hours: { days: { mon: [{ open: '09:00', close: '12:00' }, { open: '11:00', close: '13:00' }] }, closed_dates: [] } }))).toBe('hours');
    expect(bookingFormProblem(settings({ appointment_minutes: 7 }))).toBe('other');
  });
});

describe('startsPreview', () => {
  // Tuesday 1 Dec 2026, noon in Toronto. The next day with hours is Monday the 7th.
  const now = new Date('2026-12-01T17:00:00Z');

  it('lists the first start times of the next day that has booking hours', () => {
    expect(startsPreview(settings(), 'America/Toronto', now)).toEqual({ weekday: 'mon', times: ['09:00', '09:30', '10:00', '10:30', '11:00'], more: 11, stepMinutes: 30 });
  });

  it('shows what a buffer does to the day', () => {
    const preview = startsPreview(settings({ buffer_after_minutes: 10 }), 'America/Toronto', now, 3)!;
    expect(preview.times).toEqual(['09:00', '09:40', '10:20']);
    expect(preview.stepMinutes).toBe(40);
    expect(preview.more).toBe(9);
  });

  it('is null when no day has hours, or the zone cannot be read', () => {
    expect(startsPreview(settings({ hours: { days: {}, closed_dates: [] } }), 'America/Toronto', now)).toBeNull();
    expect(startsPreview(settings(), 'Mars/Olympus', now)).toBeNull();
  });
});

describe('freeTimesReadiness', () => {
  const overview = (connection: CalendarOverview['connection'], available = true): CalendarOverview => ({ available, connection });
  const connected = (over: Partial<NonNullable<CalendarOverview['connection']>> = {}): NonNullable<CalendarOverview['connection']> => ({
    provider: 'google',
    account_email: 'owner@example.test',
    status: 'active',
    calendar: { id: 'c', name: 'Bookings', timezone: 'America/Toronto' },
    connected_at: '2026-11-27T10:00:00Z',
    connected_by: 'Owner',
    ...over,
  });

  it('is ready only with saved settings and a chosen calendar', () => {
    expect(freeTimesReadiness(true, overview(connected()))).toBe('ready');
    expect(freeTimesReadiness(false, overview(connected()))).toBe('unsaved');
  });
  it('says which piece is missing', () => {
    expect(freeTimesReadiness(true, overview(null))).toBe('no_calendar');
    expect(freeTimesReadiness(true, overview(connected({ calendar: null })))).toBe('choose_calendar');
    expect(freeTimesReadiness(true, overview(connected({ status: 'needs_reconnect' })))).toBe('reconnect');
    expect(freeTimesReadiness(true, overview(null, false))).toBe('unavailable');
    expect(freeTimesReadiness(true, undefined)).toBe('unavailable');
  });
});

describe('freeDays', () => {
  it('keeps the days with something free and the first times of each', () => {
    const slot = (h: number) => ({ start: `2026-12-07T${String(h).padStart(2, '0')}:00:00.000Z`, end: `2026-12-07T${String(h).padStart(2, '0')}:30:00.000Z` });
    const response: AvailabilityResponse = {
      timezone: 'America/Toronto',
      appointment_minutes: 30,
      days: [
        { date: '2026-12-06', slots: [] },
        { date: '2026-12-07', slots: [14, 15, 16, 17].map(slot) },
      ],
    };
    expect(freeDays(response, 3)).toEqual([{ date: '2026-12-07', starts: [slot(14).start, slot(15).start, slot(16).start], more: 1, collapsible: false }]);
    expect(freeDays({ ...response, days: [{ date: '2026-12-06', slots: [] }] })).toEqual([]);
  });

  it('shows every time of an expanded day, and lets it fold back', () => {
    const slot = (h: number) => ({ start: `2026-12-07T${String(h).padStart(2, '0')}:00:00.000Z`, end: `2026-12-07T${String(h).padStart(2, '0')}:30:00.000Z` });
    const response: AvailabilityResponse = {
      timezone: 'America/Toronto',
      appointment_minutes: 30,
      days: [
        { date: '2026-12-07', slots: [14, 15, 16, 17].map(slot) },
        { date: '2026-12-08', slots: [14, 15].map((h) => ({ ...slot(h), start: slot(h).start.replace('12-07', '12-08') })) },
      ],
    };
    const [open, short] = freeDays(response, 3, new Set(['2026-12-07', '2026-12-08']));
    expect(open).toEqual({ date: '2026-12-07', starts: [14, 15, 16, 17].map((h) => slot(h).start), more: 0, collapsible: true });
    // A day with no more than the first few has nothing to fold.
    expect(short?.collapsible).toBe(false);
    expect(short?.more).toBe(0);
  });
});

describe('calendarZoneMismatch', () => {
  const withZone = (timezone: string | null, status: 'active' | 'needs_reconnect' = 'active'): CalendarOverview => ({
    available: true,
    connection: { provider: 'google', account_email: 'owner@example.test', status, calendar: { id: 'c', name: 'Bookings', timezone }, connected_at: '2026-11-27T10:00:00Z', connected_by: 'Owner' },
  });
  const winter = new Date('2026-11-30T12:00:00Z');

  it('names the calendar zone when its clock differs from the workspace', () => {
    expect(calendarZoneMismatch('America/New_York', withZone('Asia/Kolkata'), winter)).toBe('Asia/Kolkata');
  });

  it('does not call two names for one clock a difference', () => {
    expect(calendarZoneMismatch('America/New_York', withZone('America/New_York'), winter)).toBeNull();
    expect(calendarZoneMismatch('America/New_York', withZone('America/Toronto'), winter)).toBeNull();
  });

  it('finds zones that agree today and part at a clock change', () => {
    // Both UTC-7 in winter; Denver moves to UTC-6 in March and Phoenix does not.
    expect(calendarZoneMismatch('America/Denver', withZone('America/Phoenix'), winter)).toBe('America/Phoenix');
  });

  it('says nothing without a chosen calendar, a known zone or a working connection', () => {
    expect(calendarZoneMismatch('America/New_York', undefined, winter)).toBeNull();
    expect(calendarZoneMismatch('America/New_York', { available: true, connection: null }, winter)).toBeNull();
    expect(calendarZoneMismatch('America/New_York', withZone(null), winter)).toBeNull();
    expect(calendarZoneMismatch('America/New_York', withZone('Asia/Kolkata', 'needs_reconnect'), winter)).toBeNull();
    expect(calendarZoneMismatch('America/New_York', withZone('Not/AZone'), winter)).toBeNull();
  });
});

describe('callBookingReason', () => {
  it('reads the stored reason as one of three sentences the business can act on', () => {
    expect(callBookingReason('slot_taken')).toBe('slot_taken');
    expect(['booking_not_configured', 'calendar_not_connected', 'calendar_reconnect_required', 'calendar_not_selected'].map(callBookingReason)).toEqual(Array(4).fill('not_set_up'));
    expect(['calendar_unavailable', 'calendar_rejected', 'busy', 'abandoned', 'something_new', null].map(callBookingReason)).toEqual(Array(6).fill('not_confirmed'));
  });
});

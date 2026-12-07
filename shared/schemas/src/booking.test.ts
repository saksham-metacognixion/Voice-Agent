import { describe, expect, it } from 'vitest';
import {
  BOOKING_TOOL_MARGIN_MS,
  BOOKING_TOOL_NAMES,
  BOOKING_TOOL_TIMEOUT_MS,
  type BookingSettings,
  type TimeSpan,
  bookAppointmentArgs,
  bookingDetails,
  bookingReadiness,
  bookingSettingsInput,
  bookingWindows,
  candidateSlots,
  checkAvailabilityArgs,
  defaultBookingSettings,
  freeSlots,
  offerTimes,
  sendInvitationArgs,
  slotIsClear,
  slotProblem,
  slotStepMinutes,
  spokenDay,
  spokenTime,
  wallTime,
  zonedInstant,
} from './booking.js';

const TORONTO = 'America/Toronto';
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();
const starts = (slots: TimeSpan[]) => slots.map((s) => iso(s.start).slice(11, 16));

/** Mon to Fri 9 to 5, 30 minutes, no buffers, no notice. 7 Dec 2026 is a Monday; Toronto is UTC-5 that week. */
const settings = (over: Partial<BookingSettings> = {}): BookingSettings => ({
  appointment_minutes: 30,
  buffer_before_minutes: 0,
  buffer_after_minutes: 0,
  min_notice_minutes: 0,
  max_days_ahead: 30,
  hours: { days: { mon: [{ open: '09:00', close: '17:00' }], tue: [{ open: '09:00', close: '17:00' }] }, closed_dates: [] },
  ...over,
});
const MONDAY = { from: at('2026-12-07T05:00:00Z'), to: at('2026-12-08T05:00:00Z') };
const NOW = at('2026-12-01T12:00:00Z');

describe('zonedInstant', () => {
  it('reads a wall-clock time in the zone, whatever the offset', () => {
    expect(iso(zonedInstant('2026-12-07', 9 * 60, TORONTO)!)).toBe('2026-12-07T14:00:00.000Z');
    expect(iso(zonedInstant('2026-07-06', 9 * 60, TORONTO)!)).toBe('2026-07-06T13:00:00.000Z');
    expect(iso(zonedInstant('2026-12-07', 9 * 60, 'Asia/Kolkata')!)).toBe('2026-12-07T03:30:00.000Z');
    expect(iso(zonedInstant('2026-12-07', 9 * 60, 'Asia/Riyadh')!)).toBe('2026-12-07T06:00:00.000Z');
  });

  it('carries minutes past midnight into the next date', () => {
    expect(zonedInstant('2026-12-07', 1440 + 60, TORONTO)).toBe(zonedInstant('2026-12-08', 60, TORONTO));
  });

  it('moves a time the clocks skip past the gap, and takes the first of a time that happens twice', () => {
    // 8 Mar 2026: 02:00 becomes 03:00 in Toronto, so 02:30 never happens.
    expect(iso(zonedInstant('2026-03-08', 150, TORONTO)!)).toBe('2026-03-08T07:30:00.000Z');
    // 1 Nov 2026: 01:30 happens twice; the first is still daylight time (UTC-4).
    expect(iso(zonedInstant('2026-11-01', 90, TORONTO)!)).toBe('2026-11-01T05:30:00.000Z');
  });

  it('takes the first of a repeated time east of UTC too', () => {
    // 25 Oct 2026: 03:00 becomes 02:00 in Berlin, so 02:30 happens at 00:30Z and again at 01:30Z.
    expect(iso(zonedInstant('2026-10-25', 150, 'Europe/Berlin')!)).toBe('2026-10-25T00:30:00.000Z');
    // 29 Mar 2026: 02:00 becomes 03:00, so 02:30 never happens.
    expect(iso(zonedInstant('2026-03-29', 150, 'Europe/Berlin')!)).toBe('2026-03-29T01:30:00.000Z');
    // Lord Howe Island moves by half an hour: 5 Apr 2026, 01:45 happens twice.
    expect(iso(zonedInstant('2026-04-05', 105, 'Australia/Lord_Howe')!)).toBe('2026-04-04T14:45:00.000Z');
  });

  it('answers null for a zone that does not exist', () => {
    expect(zonedInstant('2026-12-07', 540, 'Mars/Olympus')).toBeNull();
  });
});

describe('candidateSlots', () => {
  it('cuts the booking hours into back-to-back appointments', () => {
    const slots = candidateSlots(settings(), TORONTO, MONDAY.from, MONDAY.to);
    expect(slots).toHaveLength(16);
    expect(iso(slots[0]!.start)).toBe('2026-12-07T14:00:00.000Z');
    expect(iso(slots[0]!.end)).toBe('2026-12-07T14:30:00.000Z');
    expect(iso(slots.at(-1)!.start)).toBe('2026-12-07T21:30:00.000Z');
  });

  it('spaces the starts by the appointment plus the larger buffer', () => {
    const s = settings({ buffer_before_minutes: 5, buffer_after_minutes: 10 });
    expect(slotStepMinutes(s)).toBe(40);
    const slots = candidateSlots(s, TORONTO, MONDAY.from, MONDAY.to);
    expect(starts(slots).slice(0, 3)).toEqual(['14:00', '14:40', '15:20']);
    // The last one must still end by 17:00 local (22:00Z).
    expect(slots.at(-1)!.end).toBeLessThanOrEqual(at('2026-12-07T22:00:00Z'));
    expect(slots).toHaveLength(12);
  });

  it('never offers an appointment that would run past closing', () => {
    const slots = candidateSlots(settings({ appointment_minutes: 45 }), TORONTO, MONDAY.from, MONDAY.to);
    // 9:00 to 17:00 holds ten 45-minute appointments; the 16:30 start would end at 17:15.
    expect(slots).toHaveLength(10);
    expect(iso(slots.at(-1)!.end)).toBe('2026-12-07T21:30:00.000Z');
  });

  it('restarts the grid at each opening of a split day', () => {
    const s = settings({ appointment_minutes: 60, hours: { days: { mon: [{ open: '09:00', close: '12:00' }, { open: '13:30', close: '15:30' }] }, closed_dates: [] } });
    expect(starts(candidateSlots(s, TORONTO, MONDAY.from, MONDAY.to))).toEqual(['14:00', '15:00', '16:00', '18:30', '19:30']);
  });

  it('offers nothing on a day without hours, a closed date, or an override with no hours', () => {
    const wednesday = { from: at('2026-12-09T05:00:00Z'), to: at('2026-12-10T05:00:00Z') };
    expect(candidateSlots(settings(), TORONTO, wednesday.from, wednesday.to)).toEqual([]);
    const closed = settings({ hours: { days: settings().hours.days, closed_dates: ['2026-12-07'] } });
    expect(candidateSlots(closed, TORONTO, MONDAY.from, MONDAY.to)).toEqual([]);
    const overridden = settings({ hours: { days: settings().hours.days, closed_dates: [], date_overrides: [{ date: '2026-12-07', intervals: [] }] } });
    expect(candidateSlots(overridden, TORONTO, MONDAY.from, MONDAY.to)).toEqual([]);
  });

  it('uses a date override in place of the weekday', () => {
    const s = settings({ hours: { days: settings().hours.days, closed_dates: [], date_overrides: [{ date: '2026-12-07', intervals: [{ open: '10:00', close: '11:00' }] }] } });
    expect(starts(candidateSlots(s, TORONTO, MONDAY.from, MONDAY.to))).toEqual(['15:00', '15:30']);
  });

  it('follows an opening past midnight, and stops at midnight before a closed date', () => {
    const late = { days: { mon: [{ open: '22:00', close: '01:00' }] }, closed_dates: [] as string[] };
    const whole = candidateSlots(settings({ appointment_minutes: 60, hours: late }), TORONTO, MONDAY.from, at('2026-12-09T05:00:00Z'));
    expect(whole.map((s) => iso(s.start))).toEqual(['2026-12-08T03:00:00.000Z', '2026-12-08T04:00:00.000Z', '2026-12-08T05:00:00.000Z']);
    const cut = candidateSlots(settings({ appointment_minutes: 60, hours: { ...late, closed_dates: ['2026-12-08'] } }), TORONTO, MONDAY.from, at('2026-12-09T05:00:00Z'));
    expect(cut.map((s) => iso(s.start))).toEqual(['2026-12-08T03:00:00.000Z', '2026-12-08T04:00:00.000Z']);
  });

  it('keeps 9:00 at 9:00 on both sides of a clock change', () => {
    const sundays = settings({ hours: { days: { sun: [{ open: '09:00', close: '10:00' }] }, closed_dates: [] } });
    const march = candidateSlots(sundays, TORONTO, at('2026-03-01T00:00:00Z'), at('2026-03-09T00:00:00Z'));
    // 1 Mar is standard time (UTC-5), 8 Mar daylight time (UTC-4).
    expect(march.map((s) => iso(s.start))).toEqual(['2026-03-01T14:00:00.000Z', '2026-03-01T14:30:00.000Z', '2026-03-08T13:00:00.000Z', '2026-03-08T13:30:00.000Z']);
  });

  it('answers nothing for a zone that does not exist', () => {
    expect(candidateSlots(settings(), 'Mars/Olympus', MONDAY.from, MONDAY.to)).toEqual([]);
    expect(bookingWindows(settings().hours, TORONTO, MONDAY.to, MONDAY.from)).toEqual([]);
  });
});

describe('freeSlots', () => {
  const day = (over: Partial<BookingSettings>, busy: TimeSpan[], now = NOW) => freeSlots({ settings: settings(over), timeZone: TORONTO, busy, from: MONDAY.from, to: MONDAY.to, now });
  const busy = (from: string, to: string): TimeSpan => ({ start: at(`2026-12-07T${from}:00Z`), end: at(`2026-12-07T${to}:00Z`) });

  it('removes every appointment a busy time overlaps, and only those', () => {
    // 10:15 to 10:45 local sits across the 10:00 and the 10:30 appointment.
    const free = starts(day({}, [busy('15:15', '15:45')]));
    expect(free).not.toContain('15:00');
    expect(free).not.toContain('15:30');
    expect(free).toContain('14:30');
    expect(free).toContain('16:00');
    expect(free).toHaveLength(14);
  });

  it('lets an appointment start the minute a busy time ends when there is no buffer', () => {
    const free = starts(day({}, [busy('14:00', '15:00')]));
    expect(free[0]).toBe('15:00');
  });

  it('needs the buffers free on both sides', () => {
    // Grid of 40 minutes: 14:00, 14:40, 15:20, 16:00. Busy 15:00 to 15:20.
    const free = starts(day({ buffer_before_minutes: 10, buffer_after_minutes: 10 }, [busy('15:00', '15:20')]));
    // 14:40 ends at 15:10 inside the busy time; 14:00 ends 14:30 and its buffer ends 14:40: clear.
    expect(free).toContain('14:00');
    expect(free).not.toContain('14:40');
    // 15:20 starts as the busy time ends, but needs 10 free minutes before it.
    expect(free).not.toContain('15:20');
    expect(free).toContain('16:00');
    expect(slotIsClear({ start: at('2026-12-07T15:30:00Z'), end: at('2026-12-07T16:00:00Z') }, [busy('15:00', '15:20')], { buffer_before_minutes: 10, buffer_after_minutes: 0 })).toBe(true);
  });

  it('holds back anything sooner than the notice', () => {
    const tenAm = at('2026-12-07T15:00:00Z');
    expect(starts(day({ min_notice_minutes: 120 }, [], tenAm))[0]).toBe('17:00');
    expect(starts(day({ min_notice_minutes: 0 }, [], tenAm))[0]).toBe('15:00');
  });

  it('offers nothing beyond the days ahead', () => {
    expect(day({ max_days_ahead: 3 }, [])).toEqual([]);
    expect(day({ max_days_ahead: 7 }, [])).toHaveLength(16);
  });
});

describe('slotProblem', () => {
  const s = settings({ min_notice_minutes: 60, max_days_ahead: 14 });
  it('accepts a start the settings produce', () => {
    expect(slotProblem(s, TORONTO, at('2026-12-07T14:30:00Z'), NOW)).toBeNull();
  });
  it('refuses a time off the grid, outside the hours or on a day off', () => {
    expect(slotProblem(s, TORONTO, at('2026-12-07T14:10:00Z'), NOW)).toBe('not_a_slot');
    expect(slotProblem(s, TORONTO, at('2026-12-07T22:00:00Z'), NOW)).toBe('not_a_slot');
    expect(slotProblem(s, TORONTO, at('2026-12-09T14:30:00Z'), NOW)).toBe('not_a_slot');
  });
  it('refuses a real slot that is too soon or too far', () => {
    expect(slotProblem(s, TORONTO, at('2026-12-07T14:30:00Z'), at('2026-12-07T14:00:00Z'))).toBe('too_soon');
    expect(slotProblem(s, TORONTO, at('2026-12-28T14:30:00Z'), NOW)).toBe('too_far');
  });
});

describe('bookingSettingsInput', () => {
  const paths = (value: unknown) => {
    const result = bookingSettingsInput.safeParse(value);
    return result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
  };

  it('accepts ordinary settings and the proposal shown before anything is saved', () => {
    expect(paths(settings())).toEqual([]);
    expect(paths(defaultBookingSettings())).toEqual([]);
  });

  it('refuses lengths and buffers off the five-minute grid or out of range', () => {
    expect(paths(settings({ appointment_minutes: 0 }))).toContain('appointment_minutes');
    expect(paths(settings({ appointment_minutes: 33 }))).toContain('appointment_minutes');
    expect(paths(settings({ appointment_minutes: 485 }))).toContain('appointment_minutes');
    expect(paths(settings({ buffer_after_minutes: 125 }))).toContain('buffer_after_minutes');
    expect(paths(settings({ buffer_before_minutes: -5 }))).toContain('buffer_before_minutes');
    expect(paths(settings({ max_days_ahead: 0 }))).toContain('max_days_ahead');
    expect(paths(settings({ max_days_ahead: 91 }))).toContain('max_days_ahead');
  });

  it('refuses hours with nothing bookable in them', () => {
    expect(paths(settings({ hours: { days: {}, closed_dates: [] } }))).toEqual(['hours.days']);
    expect(paths(settings({ hours: { days: { mon: [] }, closed_dates: [] } }))).toEqual(['hours.days']);
  });

  it('refuses an opening shorter than one appointment, and overlapping openings', () => {
    expect(paths(settings({ appointment_minutes: 60, hours: { days: { mon: [{ open: '09:00', close: '09:45' }] }, closed_dates: [] } }))).toEqual(['hours.days.mon']);
    expect(paths(settings({ hours: { days: { mon: [{ open: '09:00', close: '12:00' }, { open: '11:00', close: '13:00' }] }, closed_dates: [] } }))).toEqual(['hours.days.mon']);
    expect(paths(settings({ hours: { days: settings().hours.days, closed_dates: ['2026-02-30'] } }))).toEqual(['hours.closed_dates.0']);
  });

  it('drops a time zone sent with the hours: the workspace has one', () => {
    const parsed = bookingSettingsInput.parse({ ...settings(), hours: { ...settings().hours, timezone: 'Asia/Tokyo' } });
    expect(parsed.hours).not.toHaveProperty('timezone');
  });
});

describe('defaultBookingSettings', () => {
  it('starts from the business hours when the workspace has set them', () => {
    const hours = { days: { sat: [{ open: '10:00', close: '14:00' }] }, closed_dates: ['2026-12-25'], timezone: 'America/Toronto' };
    const proposal = defaultBookingSettings(hours);
    expect(proposal.hours).toEqual({ days: hours.days, closed_dates: ['2026-12-25'] });
    expect(proposal.appointment_minutes).toBe(30);
  });

  it('falls back to Monday to Friday 9 to 5 with no hours, or hours too short to book', () => {
    expect(Object.keys(defaultBookingSettings(null).hours.days)).toEqual(['mon', 'tue', 'wed', 'thu', 'fri']);
    expect(Object.keys(defaultBookingSettings({ days: {}, closed_dates: [] }).hours.days)).toHaveLength(5);
    expect(Object.keys(defaultBookingSettings({ days: { mon: [{ open: '09:00', close: '09:15' }] }, closed_dates: [] }).hours.days)).toHaveLength(5);
  });
});

describe('bookingDetails', () => {
  it('needs a start, takes a blank name for a caller who gave none, and lowercases the email', () => {
    expect(bookingDetails.parse({ start: '2026-12-07T14:30:00Z', name: ' Dana Lee ', email: 'Dana@Example.COM' })).toEqual({ start: '2026-12-07T14:30:00Z', name: 'Dana Lee', email: 'dana@example.com' });
    // 7 Dec: a caller who never said a name is booked without one, never under a made-up one.
    expect(bookingDetails.parse({ start: '2026-12-07T14:30:00Z', name: '  ' })).toEqual({ start: '2026-12-07T14:30:00Z', name: '' });
    expect(bookingDetails.safeParse({ start: '2026-12-07T14:30:00Z' }).success).toBe(false);
    expect(bookingDetails.safeParse({ start: 'tomorrow at ten', name: 'Dana' }).success).toBe(false);
    expect(bookingDetails.safeParse({ start: '2026-12-07T14:30:00Z', name: 'Dana', email: 'dana at example' }).success).toBe(false);
  });
});

describe('the agent tool arguments (ADR 0050)', () => {
  it('takes a date and a 24-hour time as the business reads them', () => {
    expect(checkAvailabilityArgs.safeParse({ date: '2026-12-07' }).success).toBe(true);
    expect(checkAvailabilityArgs.safeParse({ date: '2026-02-30' }).success).toBe(false);
    expect(checkAvailabilityArgs.safeParse({ date: 'tomorrow' }).success).toBe(false);
    expect(bookAppointmentArgs.safeParse({ date: '2026-12-07', time: '9:00', name: 'Dana' }).success).toBe(false);
    expect(bookAppointmentArgs.safeParse({ date: '2026-12-07', time: '24:00', name: 'Dana' }).success).toBe(false);
  });

  it('reads an optional argument sent empty as not sent, and lowers the email', () => {
    expect(bookAppointmentArgs.parse({ date: '2026-12-07', time: '09:00', name: ' Dana Lee ', email: '', phone: '  ', notes: null })).toEqual({ date: '2026-12-07', time: '09:00', name: 'Dana Lee' });
    expect(bookAppointmentArgs.parse({ date: '2026-12-07', time: '09:00', name: 'Dana', email: 'Dana@Example.Test' }).email).toBe('dana@example.test');
    expect(bookAppointmentArgs.safeParse({ date: '2026-12-07', time: '09:00', name: 'Dana', email: 'dana at example' }).success).toBe(false);
  });

  it('closes up the spaces a model leaves in a spelled address or a number said digit by digit (3 Dec)', () => {
    const args = bookAppointmentArgs.parse({ date: '2026-12-07', time: '09:00', name: 'Ria', email: 'skyt est411@gmail.com', phone: '4 1 6 5 5 5 0 1 2 4' });
    expect(args).toMatchObject({ email: 'skytest411@gmail.com', phone: '4165550124' });
    // A phone argument that is not a number is left as written.
    expect(bookAppointmentArgs.parse({ date: '2026-12-07', time: '09:00', name: 'Ria', phone: 'same as this one' }).phone).toBe('same as this one');
    expect(sendInvitationArgs.parse({ email: ' Sky Test411@Gmail.com ' }).email).toBe('skytest411@gmail.com');
    expect(sendInvitationArgs.safeParse({ email: '' }).success).toBe(false);
  });

  it('writes minutes after midnight as HH:MM', () => {
    expect([0, 545, 870, 1439].map(wallTime)).toEqual(['00:00', '09:05', '14:30', '23:59']);
  });

  it('answers ahead of the platform timeout on both tools', () => {
    for (const tool of BOOKING_TOOL_NAMES) expect(BOOKING_TOOL_TIMEOUT_MS[tool] - BOOKING_TOOL_MARGIN_MS).toBeGreaterThanOrEqual(3_000);
  });
});

describe('bookingReadiness', () => {
  it('names the first thing still missing, in the order a business sets it up', () => {
    expect(bookingReadiness(null, true)).toBe('calendar_not_connected');
    expect(bookingReadiness({ status: 'needs_reconnect', hasCalendar: true }, true)).toBe('calendar_reconnect_required');
    expect(bookingReadiness({ status: 'active', hasCalendar: false }, true)).toBe('calendar_not_selected');
    expect(bookingReadiness({ status: 'active', hasCalendar: true }, false)).toBe('booking_not_configured');
    expect(bookingReadiness({ status: 'active', hasCalendar: true }, true)).toBe('ready');
  });
});

describe('what the agent is handed to say (2 Dec QA)', () => {
  const h = (hh: number, mm = 0) => hh * 60 + mm;
  const day = [h(9), h(9, 30), h(11), h(11, 30), h(12), h(12, 30), h(13), h(13, 30), h(14), h(14, 30), h(15), h(15, 30), h(16), h(16, 30)];

  it('offers the time asked for alone when it is free, else the three closest, never the whole day', () => {
    expect(offerTimes(day, h(11))).toEqual([h(11)]);
    // 10:00 was busy on the staging call: the nearest free, earlier first on a tie.
    expect(offerTimes(day, h(10))).toEqual([h(9), h(9, 30), h(11)]);
    expect(offerTimes(day, h(20))).toEqual([h(15, 30), h(16), h(16, 30)]);
    expect(offerTimes(day).length).toBe(3);
    expect(offerTimes(day)).toEqual([h(9), h(13, 30), h(16, 30)]);
    expect(offerTimes([h(9), h(10)])).toEqual([h(9), h(10)]);
    expect(offerTimes([], h(9))).toEqual([]);
  });

  it('says a time and a day the way people say them, in the call\'s language', () => {
    expect(spokenTime(h(14))).toBe('2 PM');
    expect(spokenTime(h(14, 30), 'en-US')).toBe('2:30 PM');
    expect(spokenTime(h(0, 15), 'en-US')).toBe('12:15 AM');
    expect(spokenTime(h(14), 'fr-CA')).toMatch(/^14\sh$/);
    expect(spokenTime(h(14, 30), 'fr-CA')).toMatch(/^14\sh\s30$/);
    expect(spokenTime(h(9), 'ar-SA')).toMatch(/9/);
    expect(spokenTime(h(9), 'not a language')).toBe('9 AM');
    // 3 Dec: "10 am" under en-IN was read out as the word "am".
    for (const english of ['en-IN', 'en-GB', 'en-AU', 'en-NZ']) {
      expect(spokenTime(h(10), english)).toBe('10 AM');
      expect(spokenTime(h(16, 30), english)).toBe('4:30 PM');
    }
    expect(spokenTime(h(12), 'en-IN')).toBe('12 PM');
    expect(spokenTime(h(0), 'en-GB')).toBe('12 AM');
    expect(spokenDay('2026-12-03', 'en-US')).toBe('Thursday, December 3');
    expect(spokenDay('2026-12-03', 'fr-CA')).toBe('jeudi 3 décembre');
    expect(spokenDay('2026-12-03')).not.toMatch(/2026|12-03/);
  });

  it('takes the time the caller asked for as a preference, never a refusal', () => {
    expect(checkAvailabilityArgs.parse({ date: '2026-12-07', time: '15:00' })).toEqual({ date: '2026-12-07', time: '15:00' });
    expect(checkAvailabilityArgs.parse({ date: '2026-12-07', time: '9:30' })).toEqual({ date: '2026-12-07', time: '09:30' });
    expect(checkAvailabilityArgs.parse({ date: '2026-12-07', time: '3 PM' })).toEqual({ date: '2026-12-07' });
    expect(checkAvailabilityArgs.parse({ date: '2026-12-07', time: '25:00' })).toEqual({ date: '2026-12-07' });
    expect(checkAvailabilityArgs.parse({ date: '2026-12-07', time: '' })).toEqual({ date: '2026-12-07' });
  });
});

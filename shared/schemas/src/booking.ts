import { z } from 'zod';
import {
  type BusinessHours,
  WEEKDAY_ORDER,
  businessHours,
  closedAllDay,
  hoursProblems,
  intervalsOn,
  isRealDate,
  localClock,
  minutesOf,
  shiftDate,
} from './business-hours.js';
import { isoDateTime, paginationQuery } from './common.js';

/*
 * Booking during a call (ADR 0052): what the business sets, and the one calculation of
 * which times are free. Pure and shared, like `isOpen`: the API answers the agent with
 * `freeSlots`, the booking is checked against `slotProblem`, and the portal can preview
 * the same times.
 *
 * Times of day are the workspace's wall clock (`tenants.timezone`). Everything that
 * leaves this file is an instant.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const BOOKING_LENGTH_MIN = 5;
export const BOOKING_LENGTH_MAX = 480;
export const BOOKING_BUFFER_MAX = 120;
export const BOOKING_NOTICE_MAX = 7 * 24 * 60;
export const BOOKING_DAYS_AHEAD_MAX = 90;

const minutesField = (min: number, max: number) => z.number().int().min(min).max(max).multipleOf(5);

/** The weekly hours appointments may be booked in. The zone is always the workspace's, so none is stored. */
const bookingHours = businessHours.omit({ timezone: true });
export type BookingHours = z.infer<typeof bookingHours>;

const settingsShape = z.object({
  /** How long one appointment lasts. */
  appointment_minutes: minutesField(BOOKING_LENGTH_MIN, BOOKING_LENGTH_MAX),
  /** Free time needed before an appointment starts. */
  buffer_before_minutes: minutesField(0, BOOKING_BUFFER_MAX),
  /** Free time needed after an appointment ends. */
  buffer_after_minutes: minutesField(0, BOOKING_BUFFER_MAX),
  /** The soonest an appointment may start, counted from the moment of booking. */
  min_notice_minutes: minutesField(0, BOOKING_NOTICE_MAX),
  /** How far ahead an appointment may be booked. */
  max_days_ahead: z.number().int().min(1).max(BOOKING_DAYS_AHEAD_MAX),
  hours: bookingHours,
});

/** Lenient, for a stored row. */
export const bookingSettings = settingsShape;
export type BookingSettings = z.infer<typeof bookingSettings>;

/** How long one opening lasts, in minutes. `close` at or before `open` runs past midnight. */
function openingLength(open: string, close: string): number {
  const o = minutesOf(open);
  const c = minutesOf(close);
  return c > o ? c - o : 1440 - o + c;
}

/**
 * PUT /booking/settings. On top of the hours rules every schedule obeys: at least one
 * opening somewhere, and no opening shorter than one appointment (it could never be booked).
 */
export const bookingSettingsInput = settingsShape.superRefine((settings, ctx) => {
  for (const problem of bookingSettingsProblems(settings)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['hours', ...problem.path], message: PROBLEM_MESSAGE[problem.kind] });
});

/**
 * What is wrong with settings whose fields are each well-formed: `hours` = the schedule
 * breaks a rule every schedule obeys, `no_hours` = no day has an opening, `short` = an
 * opening shorter than one appointment. The save's rule and the form's sentence both read
 * this, so neither depends on the other's wording. Paths are inside `hours`.
 */
export type BookingSettingsProblemKind = 'hours' | 'no_hours' | 'short';
export interface BookingSettingsProblem {
  kind: BookingSettingsProblemKind;
  path: Array<string | number>;
}

const PROBLEM_MESSAGE: Record<BookingSettingsProblemKind, string> = {
  hours: 'These booking hours are not valid',
  no_hours: 'Add at least one day with booking hours',
  short: 'This opening is shorter than one appointment',
};

export function bookingSettingsProblems(settings: BookingSettings): BookingSettingsProblem[] {
  const out: BookingSettingsProblem[] = hoursProblems(settings.hours).map((problem) => ({ kind: 'hours', path: problem.path }));
  const days = Object.entries(settings.hours.days).filter(([, intervals]) => intervals && intervals.length > 0);
  if (days.length === 0) out.push({ kind: 'no_hours', path: ['days'] });
  for (const [day, intervals] of days) {
    if (intervals!.some((i) => openingLength(i.open, i.close) < settings.appointment_minutes)) out.push({ kind: 'short', path: ['days', day] });
  }
  (settings.hours.date_overrides ?? []).forEach((override, i) => {
    if (override.intervals.some((x) => openingLength(x.open, x.close) < settings.appointment_minutes)) out.push({ kind: 'short', path: ['date_overrides', i, 'intervals'] });
  });
  return out;
}

const WEEKDAYS_9_TO_5: BookingHours['days'] = Object.fromEntries(WEEKDAY_ORDER.slice(0, 5).map((day) => [day, [{ open: '09:00', close: '17:00' }]]));

/**
 * What the screen shows before anything is saved: 30 minutes, no buffers, an hour's notice,
 * 30 days ahead, in the workspace's business hours when it has set them (Mon to Fri 9 to 5
 * otherwise). A proposal only: nothing is bookable until it is saved.
 */
export function defaultBookingSettings(workspaceHours?: BusinessHours | null): BookingSettings {
  const fromWorkspace = workspaceHours && Object.values(workspaceHours.days).some((intervals) => intervals && intervals.length > 0);
  const base: BookingSettings = {
    appointment_minutes: 30,
    buffer_before_minutes: 0,
    buffer_after_minutes: 0,
    min_notice_minutes: 60,
    max_days_ahead: 30,
    hours: fromWorkspace
      ? { days: workspaceHours.days, closed_dates: workspaceHours.closed_dates, ...(workspaceHours.date_overrides ? { date_overrides: workspaceHours.date_overrides } : {}) }
      : { days: WEEKDAYS_9_TO_5, closed_dates: [] },
  };
  // The business may be open for stretches shorter than half an hour; those are not offered as a default.
  return bookingSettingsInput.safeParse(base).success ? base : { ...base, hours: { days: WEEKDAYS_9_TO_5, closed_dates: [] } };
}

/** GET|PUT /booking/settings. */
export const bookingSettingsResponse = z.object({
  /** False until the workspace has saved its settings; `settings` is then the proposal. */
  saved: z.boolean(),
  settings: bookingSettings,
  /** The zone the hours are read in: the workspace's. */
  timezone: z.string(),
  updated_at: isoDateTime.nullable(),
});
export type BookingSettingsResponse = z.infer<typeof bookingSettingsResponse>;

export const AVAILABILITY_MAX_DAYS = 14;

/**
 * GET /booking/availability. `from` is a date in the workspace's zone; today when left out.
 * It has to be a date that exists, in a year the arithmetic and the calendar can both read.
 */
export const availabilityQuery = z.object({
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((date) => isRealDate(date) && date >= '2000-01-01' && date <= '2099-12-31', 'Not a date we can show times for')
    .optional(),
  days: z.coerce.number().int().min(1).max(AVAILABILITY_MAX_DAYS).default(7),
});
export type AvailabilityQuery = z.infer<typeof availabilityQuery>;

export const availabilitySlot = z.object({ start: isoDateTime, end: isoDateTime });
export type AvailabilitySlot = z.infer<typeof availabilitySlot>;

export const availabilityResponse = z.object({
  timezone: z.string(),
  appointment_minutes: z.number().int(),
  /** One entry per date asked for, in order; a date with nothing free has no slots. */
  days: z.array(z.object({ date: z.string(), slots: z.array(availabilitySlot) })),
});
export type AvailabilityResponse = z.infer<typeof availabilityResponse>;

/** `cancelled`: it was confirmed, and the business has since removed the event from its calendar. */
export const bookingStatus = z.enum(['pending', 'confirmed', 'failed', 'cancelled']);
export type BookingStatus = z.infer<typeof bookingStatus>;

/**
 * Why a booking was not made. Ours, never the provider's words: the agent reads the
 * answer to a caller (ADR 0050, finding 12).
 */
export const bookingFailureReason = z.enum([
  /** Something else is in that time, in the calendar or among our own bookings. */
  'slot_taken',
  /** Not a start time the booking hours produce. */
  'not_a_slot',
  'too_soon',
  'too_far',
  'booking_not_configured',
  'calendar_not_connected',
  'calendar_reconnect_required',
  'calendar_not_selected',
  /** The calendar gave no usable answer in time. */
  'calendar_unavailable',
  /** The calendar refused the event. */
  'calendar_rejected',
  /** Another booking for this calendar was still being made. */
  'busy',
  /** The attempt was cut off and the calendar holds no event for it. */
  'abandoned',
]);
export type BookingFailureReason = z.infer<typeof bookingFailureReason>;

/** What a booking needs from the caller: a time. No email means no invite. */
export const bookingDetails = z.object({
  start: isoDateTime,
  /** Empty when the caller gave no name on the call (7 Dec): the business confirms it. */
  name: z.string().trim().max(120),
  phone: z.string().trim().min(1).max(32).optional(),
  email: z.string().trim().toLowerCase().email().max(254).optional(),
  notes: z.string().trim().min(1).max(500).optional(),
});
export type BookingDetails = z.infer<typeof bookingDetails>;

// ------------------------------------------------------------------ calculation

/** A stretch of time as epoch milliseconds, `[start, end)`. */
export interface TimeSpan {
  start: number;
  end: number;
}

function wallClockAsUtc(at: number, timeZone: string): number | null {
  const clock = localClock(new Date(at), timeZone);
  if (!clock) return null;
  const [y, m, d] = clock.date.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d, 0, clock.minutes);
}

/**
 * The instant at which the zone's wall clock reads `minutes` past midnight of `date`
 * (`minutes` may pass 1440 into the following days). A time that occurs twice (clocks go
 * back) is its first occurrence; a time that does not occur (clocks go forward) is moved
 * past the gap. Null for a zone Intl does not know.
 *
 * The zone's offset is read a day either side of the time as well as at it: around a
 * change the wanted time can lie under either offset, and which one the middle reading
 * gives depends on which side of UTC the zone is.
 */
export function zonedInstant(date: string, minutes: number, timeZone: string): number | null {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const wanted = Date.UTC(y, m - 1, d, 0, minutes);
  const offsets = new Set<number>();
  for (const probe of [wanted - DAY_MS, wanted, wanted + DAY_MS]) {
    const reads = wallClockAsUtc(probe, timeZone);
    if (reads === null) return null;
    offsets.add(reads - probe);
  }
  const candidates = [...offsets].map((offset) => wanted - offset);
  const exact = candidates.filter((at) => wallClockAsUtc(at, timeZone) === wanted);
  return exact.length > 0 ? Math.min(...exact) : Math.max(...candidates);
}

/** Appointments start this far apart: one appointment and the larger of its two buffers. */
export function slotStepMinutes(settings: Pick<BookingSettings, 'appointment_minutes' | 'buffer_before_minutes' | 'buffer_after_minutes'>): number {
  return settings.appointment_minutes + Math.max(settings.buffer_before_minutes, settings.buffer_after_minutes);
}

/**
 * The booking hours as instants, for every local date that can touch `[from, to)`.
 * An opening that runs past midnight is cut at midnight when the next date is closed for
 * the whole day, as the inbound hours check does.
 */
export function bookingWindows(hours: BookingHours, timeZone: string, from: number, to: number): TimeSpan[] {
  const first = localClock(new Date(from), timeZone);
  const last = localClock(new Date(to), timeZone);
  if (!first || !last || to <= from) return [];
  const out: TimeSpan[] = [];
  // One date earlier: its evening opening may run into the range.
  let day = shiftDate(first.date, -1);
  for (let guard = 0; day.date <= last.date && guard < 400; guard += 1, day = shiftDate(day.date, 1)) {
    for (const interval of intervalsOn(hours, day.date, day.weekday)) {
      const open = minutesOf(interval.open);
      const close = minutesOf(interval.close);
      const overnight = close <= open;
      const end = overnight ? (closedAllDay(hours, shiftDate(day.date, 1).date) ? 1440 : 1440 + close) : close;
      const start = zonedInstant(day.date, open, timeZone);
      const stop = zonedInstant(day.date, end, timeZone);
      if (start !== null && stop !== null && stop > start && stop > from && start < to) out.push({ start, end: stop });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * Every start time the settings produce in `[from, to)`, busy or not: from each opening's
 * first minute, one `slotStepMinutes` apart, for as long as a whole appointment still fits.
 */
export function candidateSlots(settings: BookingSettings, timeZone: string, from: number, to: number): TimeSpan[] {
  const length = settings.appointment_minutes * MINUTE_MS;
  const step = slotStepMinutes(settings) * MINUTE_MS;
  const seen = new Set<number>();
  const out: TimeSpan[] = [];
  for (const window of bookingWindows(settings.hours, timeZone, from, to)) {
    for (let start = window.start; start + length <= window.end; start += step) {
      if (start < from || start >= to || seen.has(start)) continue;
      seen.add(start);
      out.push({ start, end: start + length });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** True when nothing in `busy` touches the appointment or the free time it needs around it. */
export function slotIsClear(slot: TimeSpan, busy: readonly TimeSpan[], settings: Pick<BookingSettings, 'buffer_before_minutes' | 'buffer_after_minutes'>): boolean {
  const from = slot.start - settings.buffer_before_minutes * MINUTE_MS;
  const to = slot.end + settings.buffer_after_minutes * MINUTE_MS;
  return !busy.some((b) => b.start < to && b.end > from);
}

/** The earliest and latest instant an appointment may start when booked at `now`. */
export function bookableRange(settings: Pick<BookingSettings, 'min_notice_minutes' | 'max_days_ahead'>, now: number): TimeSpan {
  return { start: now + settings.min_notice_minutes * MINUTE_MS, end: now + settings.max_days_ahead * DAY_MS };
}

export interface FreeSlotsInput {
  settings: BookingSettings;
  timeZone: string;
  /** What is already in the calendar, plus our own bookings still being made. */
  busy: readonly TimeSpan[];
  from: number;
  to: number;
  now: number;
}

/**
 * The times an appointment can be booked in `[from, to)`: the booking hours, cut into
 * appointments, minus anything busy (buffers included), no sooner than the notice and no
 * further than the days ahead.
 */
export function freeSlots({ settings, timeZone, busy, from, to, now }: FreeSlotsInput): TimeSpan[] {
  const range = bookableRange(settings, now);
  const lower = Math.max(from, range.start);
  const upper = Math.min(to, range.end + 1);
  if (upper <= lower) return [];
  return candidateSlots(settings, timeZone, lower, upper).filter((slot) => slotIsClear(slot, busy, settings));
}

/**
 * Whether `start` is a time the settings offer at all when booked at `now`, before the
 * calendar is asked: a booking is never made for a time the availability answer could not
 * have contained (ADR 0050, decision 8).
 */
export function slotProblem(settings: BookingSettings, timeZone: string, start: number, now: number): 'not_a_slot' | 'too_soon' | 'too_far' | null {
  if (!candidateSlots(settings, timeZone, start, start + 1).some((slot) => slot.start === start)) return 'not_a_slot';
  const range = bookableRange(settings, now);
  if (start < range.start) return 'too_soon';
  if (start > range.end) return 'too_far';
  return null;
}

// ------------------------------------------------------------------ the agent's two tools (ADR 0050)

export const BOOKING_TOOL_NAMES = ['check_availability', 'book_appointment', 'send_invitation'] as const;
export type BookingToolName = (typeof BOOKING_TOOL_NAMES)[number];

/** How long the voice platform waits for each tool. Set on the tool itself, never left to its default. */
export const BOOKING_TOOL_TIMEOUT_MS: Record<BookingToolName, number> = { check_availability: 5_000, book_appointment: 8_000, send_invitation: 6_000 };
/** We answer this far ahead of the platform's timeout: past it the model is handed an error text of the platform's. */
export const BOOKING_TOOL_MARGIN_MS = 1_500;
/**
 * The most times one availability answer carries. 2 Dec, staging: handed every free time of
 * the day (14 to 16), the agent read them all out in one turn whatever the rules said, so the
 * route chooses the two or three to offer (`offerTimes`) and the agent asks again for others.
 */
export const BOOKING_TOOL_OFFER_TIMES = 3;

const toolDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).refine((date) => isRealDate(date) && date >= '2000-01-01' && date <= '2099-12-31', 'Not a date');
/** A wall-clock time in the workspace zone, 24-hour. */
const toolTime = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** A model fills an optional argument it has nothing for with an empty string. */
const blankAsAbsent = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? undefined : (value ?? undefined));

/** The time the caller asked for, when the model passes one; anything that is not a time is no preference, never a refusal. */
const preferredTime = z.preprocess((value) => {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  return match ? `${match[1]!.padStart(2, '0')}:${match[2]}` : undefined;
}, toolTime.optional().catch(undefined));

export const checkAvailabilityArgs = z.object({ date: toolDate, time: preferredTime });
export type CheckAvailabilityArgs = z.infer<typeof checkAvailabilityArgs>;

/**
 * 3 Dec, staging: the model wrote a spelled address as "skyt est411@gmail.com" and a number as
 * "4 1 6 5 5 5 0 1 2 4". Neither an address nor a number holds a space, so they are closed up.
 */
const closedUp = (value: unknown) => (typeof value === 'string' ? blankAsAbsent(value.replace(/\s+/g, '')) : blankAsAbsent(value));
const spokenPhone = (value: unknown) => (typeof value === 'string' && /^[+\d\s().-]+$/.test(value) ? closedUp(value) : blankAsAbsent(value));

/** The date and time are the business's wall clock: a model converting zones is a model booking the wrong hour. */
export const bookAppointmentArgs = z.object({
  date: toolDate,
  time: toolTime,
  /** Empty only after the caller was asked and gave none. */
  name: z.string().trim().max(120),
  email: z.preprocess(closedUp, z.string().trim().toLowerCase().email().max(254).optional()),
  phone: z.preprocess(spokenPhone, z.string().trim().max(32).optional()),
  notes: z.preprocess(blankAsAbsent, z.string().trim().max(500).optional()),
});
export type BookAppointmentArgs = z.infer<typeof bookAppointmentArgs>;

/**
 * What the model is handed. It may repeat any of it to the caller, so no error text, id or provider name.
 * `say` tells the model what to do next.
 */
export const checkAvailabilityAnswer = z.object({
  status: z.enum(['ok', 'unavailable']),
  /** `YYYY-MM-DD`, for book_appointment only. */
  date: z.string().optional(),
  /** The date as it is said aloud in the call's language ("Thursday, December 3"). */
  day: z.string().optional(),
  /** The free start times to offer, `HH:MM` in the business's own time: for book_appointment only. */
  times: z.array(z.string()),
  /** The same times as they are said aloud ("9:30 AM", "2 PM"), in the same order. */
  spoken_times: z.array(z.string()).optional(),
  /** Whether the time the caller asked for is free; absent when they named none. */
  requested_free: z.boolean().optional(),
  /** True when the date has more free times than the answer carries. */
  more: z.boolean().optional(),
  say: z.string(),
});
export type CheckAvailabilityAnswer = z.infer<typeof checkAvailabilityAnswer>;

export const bookAppointmentAnswer = z.object({
  /**
   * `confirm_first` = nothing was booked: the caller has not said yes to the email address as
   * the agent said it back. `name_first` = nothing was booked: the caller has not said the name.
   * `time_first` = nothing was booked: check_availability did not return this time on the call,
   * or the caller has not agreed to it.
   */
  status: z.enum(['confirmed', 'not_confirmed', 'confirm_first', 'name_first', 'time_first']),
  /** With `confirm_first`: the address as it is said back, one character at a time. */
  spoken_email: z.string().optional(),
  date: z.string().optional(),
  time: z.string().optional(),
  /** The booked date and time as they are said aloud in the call's language; with `time_first`, the time to offer. */
  day: z.string().optional(),
  spoken_time: z.string().optional(),
  say: z.string(),
});
export type BookAppointmentAnswer = z.infer<typeof bookAppointmentAnswer>;

/**
 * 3 Dec, staging: an email address given after "confirmed" was read back four times and went
 * nowhere, since only book_appointment could put a guest on an event. This adds the address
 * to the appointment the call already booked.
 */
export const sendInvitationArgs = z.object({ email: z.preprocess((value) => (typeof value === 'string' ? value.replace(/\s+/g, '') : value), z.string().toLowerCase().email().max(254)) });
export type SendInvitationArgs = z.infer<typeof sendInvitationArgs>;

export const sendInvitationAnswer = z.object({
  /**
   * `sent` = the calendar took the guest and sends the invitation itself. `confirm_first` =
   * nothing was sent: the agent has not said this address back, or the caller said no to it.
   */
  status: z.enum(['sent', 'confirm_first', 'not_sent']),
  /** With `confirm_first`: the address as it is said back, one character at a time. */
  spoken_email: z.string().optional(),
  say: z.string(),
});
export type SendInvitationAnswer = z.infer<typeof sendInvitationAnswer>;

/**
 * GET /booking/appointments. `upcoming` is what is in the calendar or still being settled and
 * has not ended, soonest first; `all` is every attempt, newest first, failures included.
 */
export const appointmentsQuery = paginationQuery.extend({ view: z.enum(['upcoming', 'all']).default('upcoming') });
export type AppointmentsQuery = z.infer<typeof appointmentsQuery>;

/** One booking attempt as the business reads it. From our records, never from what the agent said. */
export const appointmentItem = z.object({
  id: z.string(),
  status: bookingStatus,
  starts_at: isoDateTime,
  ends_at: isoDateTime,
  timezone: z.string(),
  caller_name: z.string(),
  caller_phone: z.string().nullable(),
  caller_email: z.string().nullable(),
  /** One of `bookingFailureReason`; null unless it failed. */
  failure_reason: z.string().nullable(),
  /** The call it was made on, when that call is in the workspace's call list. */
  call_id: z.string().nullable(),
  created_at: isoDateTime,
});
export type AppointmentItem = z.infer<typeof appointmentItem>;

/** What still stops a workspace's agent from booking. The portal's switch and the draft PATCH read the same answer. */
export type BookingReadiness = 'ready' | 'calendar_not_connected' | 'calendar_reconnect_required' | 'calendar_not_selected' | 'booking_not_configured';

export function bookingReadiness(connection: { status: 'active' | 'needs_reconnect'; hasCalendar: boolean } | null, settingsSaved: boolean): BookingReadiness {
  if (!connection) return 'calendar_not_connected';
  if (connection.status === 'needs_reconnect') return 'calendar_reconnect_required';
  if (!connection.hasCalendar) return 'calendar_not_selected';
  return settingsSaved ? 'ready' : 'booking_not_configured';
}

/** `HH:MM` for minutes after local midnight. */
export function wallTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * The free times an agent offers, as minutes after local midnight, earliest first. The time
 * the caller asked for alone when it is free; else the `count` closest to it (the earlier on a
 * tie); with no time asked, `count` spread over the day. Never more than `count`.
 */
export function offerTimes(free: readonly number[], wanted?: number, count = BOOKING_TOOL_OFFER_TIMES): number[] {
  const sorted = [...new Set(free)].sort((a, b) => a - b);
  if (sorted.length <= count && wanted === undefined) return sorted;
  if (wanted !== undefined) {
    if (sorted.includes(wanted)) return [wanted];
    return [...sorted].sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted) || a - b).slice(0, count).sort((a, b) => a - b);
  }
  if (count <= 1) return sorted.slice(0, 1);
  const picked = new Set<number>();
  for (let i = 0; i < count; i += 1) picked.add(sorted[Math.round((i * (sorted.length - 1)) / (count - 1))]!);
  return [...picked].sort((a, b) => a - b);
}

/** A locale `Intl` can read, from the call's `primary_language`; Arabic with Western digits. Else `en-US`. */
function speechLocale(language: string | undefined): string {
  const tag = (language ?? '').trim();
  try {
    if (tag && Intl.DateTimeFormat.supportedLocalesOf([tag]).length > 0) return tag.toLowerCase().startsWith('ar') ? `${tag}-u-nu-latn` : tag;
  } catch {
    // An invalid tag throws: fall through.
  }
  return 'en-US';
}

/**
 * A wall-clock time as it is said in the call's language: "2 PM" and "2:30 PM" in English,
 * "14 h" and "14 h 30" in French. 2 Dec, staging: handed "14:00", the agent said "two
 * o'clock PM"; handed nothing to say, it worked the words out itself.
 */
export function spokenTime(minutes: number, language?: string): string {
  const locale = speechLocale(language);
  // 3 Dec, staging (en-IN): Intl writes "10 am" for every English locale but en-US, and the
  // voice read "am" as the word. English times are written here, capitals always.
  if (locale.toLowerCase().split('-')[0] === 'en') {
    const hour = Math.floor(minutes / 60) % 24;
    const minute = minutes % 60;
    return `${hour % 12 === 0 ? 12 : hour % 12}${minute === 0 ? '' : `:${String(minute).padStart(2, '0')}`} ${hour < 12 ? 'AM' : 'PM'}`;
  }
  const at = new Date(Date.UTC(2027, 0, 4, Math.floor(minutes / 60), minutes % 60));
  const options: Intl.DateTimeFormatOptions = minutes % 60 === 0 ? { hour: 'numeric', timeZone: 'UTC' } : { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' };
  return new Intl.DateTimeFormat(locale, options).format(at);
}

/** A `YYYY-MM-DD` date as it is said: "Thursday, December 3" (2 Dec, staging: "Thursday 2026-12-03" was read out). */
export function spokenDay(date: string, language?: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat(speechLocale(language), { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y!, m! - 1, d!)));
}

import {
  type AvailabilityResponse,
  type BookingSettings,
  type CalendarOverview,
  type Weekday,
  bookingSettings,
  bookingSettingsInput,
  bookingSettingsProblems,
  candidateSlots,
  localClock,
  shiftDate,
  slotStepMinutes,
  zonedInstant,
} from '@portal/schemas';

/*
 * What the booking settings form on Settings → Calendar shows (ADR 0052). Pure, so each
 * decision is tested without rendering.
 */

/** The lengths and gaps offered. A value saved another way (the API takes any multiple of 5) is added to its list. */
export const LENGTH_OPTIONS = [15, 20, 30, 45, 60, 90, 120] as const;
export const BUFFER_OPTIONS = [0, 5, 10, 15, 30, 45, 60] as const;
export const NOTICE_OPTIONS = [0, 60, 120, 240, 1440, 2880] as const;
export const DAYS_AHEAD_OPTIONS = [7, 14, 30, 60, 90] as const;

export function optionsWith(options: readonly number[], current: number): number[] {
  return options.includes(current) ? [...options] : [...options, current].sort((a, b) => a - b);
}

/** How a number of minutes is worded: whole days, whole hours, hours and minutes, or minutes. */
export type DurationParts = { unit: 'minutes'; n: number } | { unit: 'hours'; n: number } | { unit: 'days'; n: number } | { unit: 'hoursMinutes'; h: number; m: number };

export function durationParts(minutes: number): DurationParts {
  if (minutes >= 1440 && minutes % 1440 === 0) return { unit: 'days', n: minutes / 1440 };
  if (minutes >= 60 && minutes % 60 === 0) return { unit: 'hours', n: minutes / 60 };
  if (minutes > 60) return { unit: 'hoursMinutes', h: Math.floor(minutes / 60), m: minutes % 60 };
  return { unit: 'minutes', n: minutes };
}

/**
 * Why the form cannot be saved as it stands, by the API's own rules (`bookingSettingsInput`):
 * `no_hours` = no day has booking hours, `short` = an opening shorter than one appointment,
 * `hours` = anything else wrong with the hours. Null when a save would be accepted.
 */
export type BookingFormProblem = 'no_hours' | 'short' | 'hours' | 'other';

export function bookingFormProblem(settings: BookingSettings): BookingFormProblem | null {
  const result = bookingSettingsInput.safeParse(settings);
  if (result.success) return null;
  // A field out of its own range (a length that is not a multiple of 5, a malformed time).
  const shape = bookingSettings.safeParse(settings);
  if (!shape.success) return shape.error.issues.some((issue) => issue.path[0] === 'hours') ? 'hours' : 'other';
  const kinds = bookingSettingsProblems(shape.data).map((problem) => problem.kind);
  if (kinds.includes('no_hours')) return 'no_hours';
  if (kinds.includes('short')) return 'short';
  return kinds.includes('hours') ? 'hours' : 'other';
}

export interface StartsPreview {
  weekday: Weekday;
  /** The first start times of that day, HH:MM in the workspace zone. */
  times: string[];
  /** How many more there are after `times`. */
  more: number;
  stepMinutes: number;
}

/**
 * The start times the settings produce on the first day in the coming week that has any,
 * so the owner sees what a buffer does to the day before saving. Null when no day does.
 */
export function startsPreview(settings: BookingSettings, timeZone: string, now: Date, show = 5): StartsPreview | null {
  const today = localClock(now, timeZone);
  if (!today) return null;
  for (let offset = 1; offset <= 7; offset += 1) {
    const day = shiftDate(today.date, offset);
    const from = zonedInstant(day.date, 0, timeZone);
    const to = zonedInstant(shiftDate(day.date, 1).date, 0, timeZone);
    if (from === null || to === null) return null;
    const slots = candidateSlots(settings, timeZone, from, to);
    if (slots.length === 0) continue;
    const times = slots.map((slot) => localClock(new Date(slot.start), timeZone)!.time);
    return { weekday: day.weekday, times: times.slice(0, show), more: Math.max(0, times.length - show), stepMinutes: slotStepMinutes(settings) };
  }
  return null;
}

/**
 * What the free-times check can do right now: it reads the saved settings and the chosen
 * calendar, so each one missing is its own sentence rather than an error after the click.
 */
export type FreeTimesReadiness = 'ready' | 'unsaved' | 'no_calendar' | 'choose_calendar' | 'reconnect' | 'unavailable';

export function freeTimesReadiness(saved: boolean, calendar: CalendarOverview | undefined): FreeTimesReadiness {
  if (!calendar) return 'unavailable';
  if (!calendar.connection) return calendar.available ? 'no_calendar' : 'unavailable';
  if (calendar.connection.status === 'needs_reconnect') return 'reconnect';
  if (!calendar.connection.calendar) return 'choose_calendar';
  return saved ? 'ready' : 'unsaved';
}

export interface FreeDay {
  date: string;
  /** ISO instants of the free times shown: the first few, or all of them on an expanded day. */
  starts: string[];
  /** How many more the day has after `starts`; 0 on an expanded day. */
  more: number;
  /** An expanded day that can be folded back to its first few times. */
  collapsible: boolean;
}

/**
 * The days of an availability answer that have something free, with the first few times of
 * each. A day in `expanded` shows every time (2 Dec QA: "9 more" was text the owner could not open).
 */
export function freeDays(response: AvailabilityResponse, show = 6, expanded: ReadonlySet<string> = new Set()): FreeDay[] {
  return response.days
    .filter((day) => day.slots.length > 0)
    .map((day) => {
      const all = expanded.has(day.date);
      const starts = (all ? day.slots : day.slots.slice(0, show)).map((slot) => slot.start);
      return { date: day.date, starts, more: day.slots.length - starts.length, collapsible: all && day.slots.length > show };
    });
}

/** A zone's offset from UTC at an instant, as Intl writes it ("GMT-05:00"). Null for a zone Intl cannot read. */
function zoneOffset(timeZone: string, at: Date): string | null {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? null;
  } catch {
    return null;
  }
}

const ZONE_SAMPLE_MS = 15 * 86_400_000;

/**
 * The chosen calendar's zone when its clock differs from the workspace's at any time in the
 * coming year, else null. Google reports an all-day event as a day in the calendar's zone
 * (measured 30 Nov, ADR 0052), so with different clocks it blocks part of two days here.
 * Two names for one clock (America/Toronto, America/New_York) are not a difference; two
 * zones that agree today and part at a clock change are.
 */
export function calendarZoneMismatch(workspaceZone: string, calendar: CalendarOverview | undefined, now: Date = new Date()): string | null {
  const connection = calendar?.connection;
  const calendarZone = connection?.status === 'active' ? connection.calendar?.timezone : null;
  if (!calendarZone || calendarZone === workspaceZone) return null;
  for (let i = 0; i <= 24; i += 1) {
    const at = new Date(now.getTime() + i * ZONE_SAMPLE_MS);
    const [ours, theirs] = [zoneOffset(workspaceZone, at), zoneOffset(calendarZone, at)];
    // A zone that cannot be read is not something this warning can speak about.
    if (ours === null || theirs === null) return null;
    if (ours !== theirs) return calendarZone;
  }
  return null;
}

/** Why a booking on a call was not made, as one of three plain sentences (the D2 call drawer). */
export type CallBookingReason = 'slot_taken' | 'not_set_up' | 'not_confirmed';

const NOT_SET_UP = new Set(['booking_not_configured', 'calendar_not_connected', 'calendar_reconnect_required', 'calendar_not_selected']);

export function callBookingReason(failureReason: string | null): CallBookingReason {
  if (failureReason === 'slot_taken') return 'slot_taken';
  return failureReason && NOT_SET_UP.has(failureReason) ? 'not_set_up' : 'not_confirmed';
}

import { Injectable, Logger } from '@nestjs/common';
import { withWorkspace } from '@portal/db';
import { type AvailabilityQuery, type AvailabilityResponse, type BookingSettings, type TimeSpan, freeSlots, localClock, shiftDate, zonedInstant } from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import { CalendarService, GoogleCalendarGateway, GoogleRejected } from '../calendar';
import { type BookingContext, BookingSettingsService } from './booking-settings.service';

const MINUTE_MS = 60_000;

/**
 * How long a booking still being made counts as taken when availability is read. Longer
 * than the booking lock can be held; past it the attempt was cut off, and if it did create
 * its event the calendar itself reports the time as busy.
 */
export const PENDING_FRESH_MS = 2 * MINUTE_MS;

export interface FreeTimes {
  settings: BookingSettings;
  timezone: string;
  slots: TimeSpan[];
}

/**
 * ADR 0052: the free times of a workspace. Booking hours cut into appointments, minus
 * what the connected calendar reports busy and our own bookings still being made.
 * Read, close, ask Google, compute: no network inside `withWorkspace`.
 */
@Injectable()
export class AvailabilityService {
  private readonly log = new Logger(AvailabilityService.name);

  constructor(
    private readonly settings: BookingSettingsService,
    private readonly calendar: CalendarService,
    private readonly google: GoogleCalendarGateway,
  ) {}

  /** Free appointment times that start in `[from, to)`, as booked at `now`. Throws the calendar routes' own errors. */
  async freeTimes(workspaceId: string, from: Date, to: Date, now = new Date(), googleTimeoutMs?: number): Promise<FreeTimes> {
    return this.freeTimesIn(await this.settings.context(workspaceId), workspaceId, from, to, now, googleTimeoutMs);
  }

  private async freeTimesIn(context: BookingContext, workspaceId: string, from: Date, to: Date, now: Date, googleTimeoutMs?: number): Promise<FreeTimes> {
    if (!context.timezoneValid) throw new AppError('WORKSPACE_TIMEZONE_INVALID', 'The workspace time zone is not one we recognise. Set it in Settings.');
    if (!context.settings) throw new AppError('BOOKING_NOT_CONFIGURED', 'Save your booking hours and appointment length first.');
    const settings = context.settings;
    // The buffers reach past the range on both sides.
    const busyFrom = new Date(from.getTime() - settings.buffer_before_minutes * MINUTE_MS);
    const busyTo = new Date(to.getTime() + (settings.appointment_minutes + settings.buffer_after_minutes) * MINUTE_MS);

    let calendarBusy: { start: Date; end: Date }[];
    let ours: TimeSpan[];
    try {
      // Only what is being booked on the calendar the answer is about counts as taken.
      [calendarBusy, ours] = await this.calendar.withCalendar(workspaceId, (access) =>
        Promise.all([this.google.freeBusy(access.accessToken, access.calendarId, busyFrom, busyTo, googleTimeoutMs), this.inFlight(workspaceId, access.calendarId, busyFrom, busyTo)]),
      );
    } catch (error) {
      if (!(error instanceof GoogleRejected)) throw error;
      // The calendar refused the question itself. Nothing the person asking can change.
      this.log.error(`free/busy for workspace ${workspaceId} was refused with HTTP ${error.status}`);
      throw new AppError('UPSTREAM_UNAVAILABLE', 'We could not read the calendar. Please try again in a moment.');
    }
    const busy: TimeSpan[] = [...calendarBusy.map((b) => ({ start: b.start.getTime(), end: b.end.getTime() })), ...ours];
    return { settings, timezone: context.timezone, slots: freeSlots({ settings, timeZone: context.timezone, busy, from: from.getTime(), to: to.getTime(), now: now.getTime() }) };
  }

  /** The free start times on one local date, as minutes after midnight. What `check_availability` answers with (ADR 0050). */
  async onDate(workspaceId: string, date: string, now = new Date(), googleTimeoutMs?: number): Promise<{ timezone: string; minutes: number[] }> {
    const context = await this.settings.context(workspaceId);
    const from = context.timezoneValid ? zonedInstant(date, 0, context.timezone) : null;
    const to = context.timezoneValid ? zonedInstant(shiftDate(date, 1).date, 0, context.timezone) : null;
    if (from === null || to === null) throw new AppError('WORKSPACE_TIMEZONE_INVALID', 'The workspace time zone is not one we recognise. Set it in Settings.');
    const free = await this.freeTimesIn(context, workspaceId, new Date(from), new Date(to), now, googleTimeoutMs);
    const minutes = free.slots.map((slot) => localClock(new Date(slot.start), free.timezone)?.minutes).filter((m): m is number => m !== undefined);
    return { timezone: free.timezone, minutes };
  }

  /** GET /booking/availability: the free times of up to fourteen local dates, grouped by date. */
  async forDates(ctx: WorkspaceContext, query: AvailabilityQuery, now = new Date()): Promise<AvailabilityResponse> {
    const context = await this.settings.context(ctx.workspaceId);
    const today = localClock(now, context.timezone);
    if (!today) throw new AppError('WORKSPACE_TIMEZONE_INVALID', 'The workspace time zone is not one we recognise. Set it in Settings.');
    const first = query.from ?? today.date;
    const dates = Array.from({ length: query.days }, (_, i) => shiftDate(first, i).date);
    const from = zonedInstant(first, 0, context.timezone);
    const to = zonedInstant(shiftDate(first, query.days).date, 0, context.timezone);
    if (from === null || to === null) throw new AppError('WORKSPACE_TIMEZONE_INVALID', 'The workspace time zone is not one we recognise. Set it in Settings.');
    const free = await this.freeTimesIn(context, ctx.workspaceId, new Date(from), new Date(to), now);
    const byDate = new Map<string, { start: string; end: string }[]>(dates.map((date) => [date, []]));
    for (const slot of free.slots) {
      const date = localClock(new Date(slot.start), free.timezone)?.date;
      byDate.get(date ?? '')?.push({ start: new Date(slot.start).toISOString(), end: new Date(slot.end).toISOString() });
    }
    return { timezone: free.timezone, appointment_minutes: free.settings.appointment_minutes, days: dates.map((date) => ({ date, slots: byDate.get(date)! })) };
  }

  /** Our own bookings on this calendar whose event may not be in it yet. */
  private async inFlight(workspaceId: string, calendarId: string, from: Date, to: Date): Promise<TimeSpan[]> {
    const rows = await withWorkspace(workspaceId, (db) =>
      db.booking.findMany({
        where: { tenantId: workspaceId, calendarId, status: 'pending', startsAt: { lt: to }, endsAt: { gt: from }, createdAt: { gt: new Date(Date.now() - PENDING_FRESH_MS) } },
        select: { startsAt: true, endsAt: true },
      }),
    );
    return rows.map((row) => ({ start: row.startsAt.getTime(), end: row.endsAt.getTime() }));
  }
}

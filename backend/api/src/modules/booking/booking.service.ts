import { Injectable, Logger } from '@nestjs/common';
import { type Prisma, withWorkspace } from '@portal/db';
import { type BookingDetails, type BookingFailureReason, type BookingSettings, bookingFailureReason, slotIsClear, slotProblem } from '@portal/schemas';
import { randomUUID } from 'node:crypto';
import { AppError } from '../../common/errors/app-error';
import { OpsAlertService } from '../alerts';
import { type CalendarAccess, CalendarService, type GoogleEvent, GoogleCalendarGateway, GoogleRejected } from '../calendar';
import { RedisCache, redisKeys } from '../redis';
import { PENDING_FRESH_MS } from './availability.service';
import { BookingSettingsService } from './booking-settings.service';

const MINUTE_MS = 60_000;

/** The lock outlives the slowest booking: a token refresh, the look-ups of our own rows, the free/busy check and the insert. */
export const BOOKING_LOCK_TTL_S = 60;
/**
 * The latest an event may still be sent to the calendar, counted from taking the lock: the
 * insert's own deadline and a margin short of the lock's end. A booking that slow creates
 * nothing, so it can never finish after someone else was let in.
 */
export const BOOKING_INSERT_BY_MS = BOOKING_LOCK_TTL_S * 1_000 - 15_000;
/** How long a booking waits for the one in front of it before it is refused as `busy`. */
export const BOOKING_LOCK_WAIT_MS = 4_000;
const LOCK_POLL_MS = 100;
/** One request to the calendar while a caller is on the line. */
export const BOOKING_GOOGLE_TIMEOUT_MS = 5_000;
/** How long a repeat of a request waits for the first one's answer. */
export const BOOKING_REPEAT_WAIT_MS = 6_000;
/** With less than this left to answer in, no event is sent: the likeliest end would be an insert nobody heard the answer to. */
export const BOOKING_MIN_INSERT_MS = 2_000;
const REPEAT_POLL_MS = 200;

export interface BookInput {
  workspaceId: string;
  /** Already parsed with `bookingDetails` by the caller. */
  details: BookingDetails;
  /**
   * When the caller needs its answer by, as epoch milliseconds (ADR 0050: our own deadline,
   * short of the tool's `timeout_ms`). The wait for the lock, the wait for a twin and every
   * request to the calendar are cut to fit, and an event is not sent with less than
   * `BOOKING_MIN_INSERT_MS` left. A token refresh keeps the calendar module's own deadline.
   */
  answerBy?: number;
  /**
   * The voice platform's id for this tool invocation. Its own retry repeats it, so it is
   * the key that makes a retry return the first attempt's answer (ADR 0050, decision 4).
   */
  toolCallId: string;
  /** The call the booking is made on. With the slot, the key for the model asking twice. */
  callId?: string | null;
  agentId?: string | null;
  source?: 'call' | 'test';
  now?: Date;
}

/**
 * `no_booking` = this call has no confirmed appointment to invite anyone to; `gone` = the
 * business removed its event; `unavailable` = the calendar could not be asked or did not answer.
 */
export type InvitationOutcome = { status: 'sent'; bookingId: string; start: Date; timezone: string } | { status: 'not_sent'; reason: 'no_booking' | 'gone' | 'unavailable' };

export type BookingOutcome =
  | { status: 'confirmed'; bookingId: string; start: Date; end: Date; /** True when an earlier request made this booking. */ repeated: boolean }
  | { status: 'not_confirmed'; reason: BookingFailureReason; /** Null when it was refused before anything was recorded. */ bookingId: string | null };

type BookingRow = Prisma.BookingGetPayload<object>;

interface Slot {
  settings: BookingSettings;
  businessName: string;
  timezone: string;
  start: Date;
  end: Date;
}

const refused = (reason: BookingFailureReason, bookingId: string | null = null): BookingOutcome => ({ status: 'not_confirmed', reason, bookingId });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What is left of the caller's time, when it gave a limit. */
const timeLeft = (answerBy: number | undefined) => (answerBy === undefined ? Number.POSITIVE_INFINITY : answerBy - Date.now());
/** The deadline of one request to the calendar: its usual one, or what the caller has left. */
const googleTimeout = (answerBy: number | undefined) => Math.max(1, Math.min(BOOKING_GOOGLE_TIMEOUT_MS, timeLeft(answerBy)));

/**
 * A `pending` row young enough that its event may still arrive. The insert's deadline is
 * ours, not the calendar's: a request we stopped waiting for can create its event a moment
 * later, so "no event" about a young row is not yet an answer. It keeps its time until then.
 */
const mayStillArrive = (row: BookingRow) => row.status === 'pending' && Date.now() - row.createdAt.getTime() < PENDING_FRESH_MS;

/** The calendar event's id for a booking: the row id without dashes (0-9 and a-f, which Google accepts). */
export const eventIdFor = (bookingId: string) => bookingId.replace(/-/g, '');

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/** Postgres 23P01 from `bookings_no_overlap_excl`. Prisma has no code of its own for it. */
function isOverlapViolation(error: unknown): boolean {
  return /23P01|bookings_no_overlap_excl|exclusion constraint/i.test(error instanceof Error ? error.message : '');
}

/**
 * The event's title. The caller is a guest on the business's own event and reads the same
 * title in their invitation: "Appointment with Ria" was sent to Ria (3 Dec QA). It names the
 * business for the caller and the caller for the business.
 */
export function eventSummary(callerName: string, businessName: string): string {
  const business = businessName.trim();
  const caller = callerName.trim();
  // A caller who gave no name (7 Dec): the title names the business alone, never an empty ": ".
  if (!caller) return business ? `Appointment at ${business}` : 'Appointment';
  return business ? `Appointment at ${business}: ${caller}` : `Appointment: ${caller}`;
}

/**
 * The event's notes. The caller is a guest on the business's own event and reads the same
 * text in the invitation, so nothing here is written for the business alone (3 Dec QA: the
 * caller read "Email: …" and "Booked by phone through Oraly."). The email address is the
 * guest and is not repeated; the phone number stays, since the business has to be able to
 * call and the guest reads their own number.
 */
export function eventDescription(row: { callerPhone?: string | null; notes?: string | null }): string {
  return [row.notes?.trim() || null, row.callerPhone ? `Phone: ${row.callerPhone}` : null, 'Booked by phone.'].filter(Boolean).join('\n');
}

/** The calendar routes' errors, as the reason a booking records. */
function reasonOf(error: unknown): BookingFailureReason {
  if (error instanceof GoogleRejected) return 'calendar_rejected';
  if (error instanceof AppError) {
    if (error.code === 'CALENDAR_NOT_CONNECTED') return 'calendar_not_connected';
    if (error.code === 'CALENDAR_RECONNECT_REQUIRED') return 'calendar_reconnect_required';
    if (error.code === 'CALENDAR_NOT_SELECTED') return 'calendar_not_selected';
  }
  return 'calendar_unavailable';
}

/**
 * ADR 0052: making a booking, and keeping two callers out of one time.
 *
 * Four things do that, each for a different way it can go wrong:
 *  - `lock:booking:{ws}`: one booking at a time per calendar, so the check and the insert
 *    of one cannot interleave with another's.
 *  - `bookings_no_overlap_excl`: two rows that hold their time cannot overlap, whatever
 *    happened to the lock.
 *  - the free/busy check right before the insert: what a person added to the calendar by hand.
 *  - the row id as the event id: an attempt cut off mid-insert is settled by asking the
 *    calendar, and a second insert under the same id creates nothing.
 *
 * The lock can still be lost (Redis restarted, a stalled process), so no answer says
 * "confirmed" unless the row was moved to `confirmed` by the request that answers.
 *
 * Every step is read, close, ask Google, reopen to write: no network inside `withWorkspace`.
 */
@Injectable()
export class BookingService {
  private readonly log = new Logger(BookingService.name);

  constructor(
    private readonly settings: BookingSettingsService,
    private readonly calendar: CalendarService,
    private readonly google: GoogleCalendarGateway,
    private readonly redis: RedisCache,
    private readonly alerts: OpsAlertService,
  ) {}

  async book(request: BookInput): Promise<BookingOutcome> {
    const began = Date.now();
    const now = request.now ?? new Date();
    const start = new Date(request.details.start);
    if (Number.isNaN(start.getTime())) return refused('not_a_slot');
    const input = await this.keyedByTime(request, start);
    const waitUntil = Math.min(began + BOOKING_REPEAT_WAIT_MS, input.answerBy ?? Number.POSITIVE_INFINITY);

    // A repeat of this tool call, or the same call asking for the time it already holds.
    // One still `pending` is either being made right now or was cut off; the lock says which.
    const earlier = await this.findEarlier(input, start);
    if (earlier && earlier.status !== 'pending') return this.answerOf(earlier, true, waitUntil);

    let slot: Slot | null = null;
    if (!earlier) {
      const planned = await this.plan(input.workspaceId, start, now);
      if ('refusal' in planned) return refused(planned.refusal);
      slot = planned;
    }

    const lockKey = redisKeys.bookingLock(input.workspaceId);
    const token = randomUUID();
    if (!(await this.takeLock(lockKey, token, input.answerBy))) {
      // The first attempt is still at work: its answer is waited for, never a second attempt.
      return earlier ? this.answerOf(earlier, true, waitUntil) : refused('busy');
    }
    const lockedAt = Date.now();
    try {
      // The request in front of us may have been this one's twin.
      const twin = await this.findEarlier(input, start);
      if (twin && twin.status !== 'pending') return await this.answerOf(twin, true, waitUntil);
      if (twin) {
        // Under the lock nothing is being made, so this attempt was cut off: the calendar says how it ended.
        const settled = await this.settleCutOff(twin, input);
        if (settled) return settled;
      }
      if (!slot) {
        const planned = await this.plan(input.workspaceId, start, now);
        if ('refusal' in planned) return refused(planned.refusal);
        slot = planned;
      }
      return await this.bookUnderLock(input, slot, lockedAt);
    } finally {
      await this.redis.releaseLock(lockKey, token);
    }
  }

  /**
   * After a call: asks the calendar how each attempt of that call still `pending` ended.
   * `late` are the ones found confirmed, which the caller was told were not; a row the
   * calendar could not answer for stays `pending`. Throws nothing.
   *
   * The calendar is asked before the lock is taken, about every row at once: a caller on
   * the line waits `BOOKING_LOCK_WAIT_MS` for the lock at most, so it is held for the writes only.
   */
  async settleCall(workspaceId: string, callId: string): Promise<{ late: string[] }> {
    const pending = await withWorkspace(workspaceId, (db) => db.booking.findMany({ where: { tenantId: workspaceId, callId, status: 'pending' } }));
    if (pending.length === 0) return { late: [] };
    const answers = await Promise.all(
      pending.map(async (row) => {
        try {
          return { row, event: await this.calendar.withCalendar(workspaceId, (access) => this.google.eventExists(access.accessToken, row.calendarId, eventIdFor(row.id), BOOKING_GOOGLE_TIMEOUT_MS)) };
        } catch (error) {
          this.log.warn(`booking ${row.id}: could not be settled after its call (${reasonOf(error)})`);
          return null;
        }
      }),
    );
    const lockKey = redisKeys.bookingLock(workspaceId);
    const token = randomUUID();
    // Without the lock an attempt may still be at work, and its row is not ours to settle.
    if (!(await this.takeLock(lockKey, token))) return { late: [] };
    const late: string[] = [];
    try {
      for (const answer of answers) {
        if (!answer) continue;
        const { row, event } = answer;
        if (event) {
          if (await this.settle(row.id, workspaceId, 'pending', { status: 'confirmed', eventLink: event.link })) late.push(row.id);
        } else if (!mayStillArrive(row)) {
          await this.settle(row.id, workspaceId, 'pending', { status: 'failed', failureReason: 'abandoned' });
        }
      }
    } finally {
      await this.redis.releaseLock(lockKey, token);
    }
    return { late };
  }

  /** Whether this call has an appointment an invitation could be sent for. */
  async hasConfirmed(workspaceId: string, callId: string): Promise<boolean> {
    const row = await withWorkspace(workspaceId, (db) => db.booking.findFirst({ where: { tenantId: workspaceId, callId, status: 'confirmed' }, select: { id: true } }));
    return row !== null;
  }

  /**
   * Adds the caller's email address to the appointment this call booked, so the calendar
   * emails the invitation (3 Dec: an address given after "confirmed" went nowhere). The
   * newest confirmed booking of the call is the one meant. Repeating it with the address the
   * booking already holds asks nobody anything. The time is not touched, so no lock is taken.
   */
  async invite(input: { workspaceId: string; callId: string; email: string; answerBy?: number }): Promise<InvitationOutcome> {
    const { workspaceId, callId, email } = input;
    const row = await withWorkspace(workspaceId, (db) => db.booking.findFirst({ where: { tenantId: workspaceId, callId, status: 'confirmed' }, orderBy: { createdAt: 'desc' } }));
    if (!row) return { status: 'not_sent', reason: 'no_booking' };
    const sent: InvitationOutcome = { status: 'sent', bookingId: row.id, start: row.startsAt, timezone: row.timezone };
    if (row.callerEmail === email) return sent;
    if (timeLeft(input.answerBy) < BOOKING_MIN_INSERT_MS) return { status: 'not_sent', reason: 'unavailable' };
    let there: boolean;
    try {
      there = await this.calendar.withCalendar(workspaceId, (access) =>
        this.google.inviteGuest(access.accessToken, row.calendarId, eventIdFor(row.id), { email, description: eventDescription(row) }, googleTimeout(input.answerBy)),
      );
    } catch (error) {
      this.log.warn(`booking ${row.id}: the invitation could not be added (${reasonOf(error)})`);
      return { status: 'not_sent', reason: 'unavailable' };
    }
    if (!there) return { status: 'not_sent', reason: 'gone' };
    await withWorkspace(workspaceId, (db) => db.booking.updateMany({ where: { id: row.id, tenantId: workspaceId }, data: { callerEmail: email } }));
    return sent;
  }

  /** The settings' verdict on a start time, before the calendar is asked anything. */
  private async plan(workspaceId: string, start: Date, now: Date): Promise<Slot | { refusal: BookingFailureReason }> {
    const context = await this.settings.context(workspaceId);
    if (!context.settings || !context.timezoneValid) return { refusal: 'booking_not_configured' };
    const problem = slotProblem(context.settings, context.timezone, start.getTime(), now.getTime());
    if (problem) return { refusal: problem };
    return { settings: context.settings, businessName: context.businessName, timezone: context.timezone, start, end: new Date(start.getTime() + context.settings.appointment_minutes * MINUTE_MS) };
  }

  /**
   * An earlier attempt of this request that never heard back from the calendar. Its event
   * is there (the booking was made: that is the answer) or it is not. Not there and the row
   * is young: the event may still arrive, so the row keeps its time and the answer is that
   * the calendar has not said. Not there and older: written off. Null = written off and the
   * request may try again; a retry of the same tool call cannot, since the tool call has
   * its one row, and is answered `abandoned`.
   */
  private async settleCutOff(row: BookingRow, input: BookInput): Promise<BookingOutcome | null> {
    let event: GoogleEvent | null;
    try {
      event = await this.calendar.withCalendar(input.workspaceId, (access) => this.google.eventExists(access.accessToken, row.calendarId, eventIdFor(row.id), googleTimeout(input.answerBy)));
    } catch (error) {
      return refused(reasonOf(error), row.id);
    }
    if (event) {
      await this.settle(row.id, row.tenantId, 'pending', { status: 'confirmed', eventLink: event.link });
      return { status: 'confirmed', bookingId: row.id, start: row.startsAt, end: row.endsAt, repeated: true };
    }
    if (mayStillArrive(row)) return refused('calendar_unavailable', row.id);
    await this.settle(row.id, row.tenantId, 'pending', { status: 'failed', failureReason: 'abandoned' });
    return row.toolCallId === input.toolCallId ? refused('abandoned', row.id) : null;
  }

  private async bookUnderLock(input: BookInput, slot: Slot, lockedAt: number): Promise<BookingOutcome> {
    const { settings, start, end } = slot;
    const { workspaceId } = input;

    let access: CalendarAccess;
    try {
      access = await this.calendar.withCalendar(workspaceId, async (a) => a);
    } catch (error) {
      return refused(reasonOf(error));
    }

    const row = {
      id: randomUUID(),
      tenantId: workspaceId,
      calendarId: access.calendarId,
      startsAt: start,
      endsAt: end,
      timezone: slot.timezone,
      callerName: input.details.name,
      callerPhone: input.details.phone ?? null,
      callerEmail: input.details.email ?? null,
      notes: input.details.notes ?? null,
      source: input.source ?? 'call',
      callId: input.callId ?? null,
      agentId: input.agentId ?? null,
      toolCallId: input.toolCallId,
    };
    const record = (reason: BookingFailureReason) => this.recordRefusal(row, reason, input, start);

    // Our own bookings around this time. Under the lock none of them is being made right
    // now, so one still `pending` was cut off, and a `confirmed` one may have been removed
    // or moved in the calendar by the business: the calendar says which.
    const around = { from: new Date(start.getTime() - settings.buffer_before_minutes * MINUTE_MS), to: new Date(end.getTime() + settings.buffer_after_minutes * MINUTE_MS) };
    let held: BookingRow[];
    try {
      held = await this.settleHeld(access, around.from, around.to, googleTimeout(input.answerBy));
    } catch (error) {
      return record(reasonOf(error));
    }
    if (held.length > 0) return record('slot_taken');

    // The claim: from here the time is ours and the tool call has one row.
    try {
      await withWorkspace(workspaceId, (db) => db.booking.create({ data: { ...row, status: 'pending' } }));
    } catch (error) {
      if (isUniqueViolation(error)) {
        const twin = await this.findEarlier(input, start);
        if (twin) return this.answerOf(twin, true);
      }
      if (isOverlapViolation(error)) return record('slot_taken');
      throw error;
    }

    // What a person put in the calendar by hand, read right before the event is created.
    try {
      const busy = await this.calendar.readingGoogle(access, () => this.google.freeBusy(access.accessToken, access.calendarId, around.from, around.to, googleTimeout(input.answerBy)));
      const spans = busy.map((b) => ({ start: b.start.getTime(), end: b.end.getTime() }));
      if (!slotIsClear({ start: start.getTime(), end: end.getTime() }, spans, settings)) return await this.fail(row.id, workspaceId, 'slot_taken');
    } catch (error) {
      // Nothing was created: the attempt ends here and frees the time.
      return await this.fail(row.id, workspaceId, reasonOf(error));
    }

    // Too slow to finish while the lock is still ours, or before the caller stops listening:
    // nothing is sent, so nothing is left to settle.
    if (Date.now() - lockedAt > BOOKING_INSERT_BY_MS || timeLeft(input.answerBy) < BOOKING_MIN_INSERT_MS) return await this.fail(row.id, workspaceId, 'calendar_unavailable');

    let event: { link: string | null };
    try {
      event = await this.calendar.readingGoogle(access, () =>
        this.google.insertEvent(
          access.accessToken,
          access.calendarId,
          {
            id: eventIdFor(row.id),
            summary: eventSummary(row.callerName, slot.businessName),
            description: eventDescription(row),
            start,
            end,
            timeZone: slot.timezone,
            attendeeEmail: row.callerEmail,
          },
          googleTimeout(input.answerBy),
        ),
      );
    } catch (error) {
      const reason = reasonOf(error);
      if (reason === 'calendar_unavailable') {
        // No answer is not a refusal: the event may exist. The row stays `pending`, keeps
        // its time, and is settled from the calendar by the next booking around it.
        this.log.warn(`booking ${row.id}: the calendar gave no answer to the insert; left pending`);
        return refused('calendar_unavailable', row.id);
      }
      return await this.fail(row.id, workspaceId, reason);
    }
    if (await this.settle(row.id, workspaceId, 'pending', { status: 'confirmed', eventLink: event.link })) return { status: 'confirmed', bookingId: row.id, start, end, repeated: false };
    return this.answerDisplaced(row.id, workspaceId, { start, end, eventLink: event.link });
  }

  /**
   * The event was created, and the row was no longer `pending` to confirm: someone settled
   * it while the insert was on its way. The answer is what the database holds, never what
   * this request believes. A row written off as `abandoned` is put back, since its event
   * does exist; when the time has gone to another booking meanwhile it cannot be, and the
   * calendar then holds an event no booking stands behind, which ops is told about.
   */
  private async answerDisplaced(bookingId: string, workspaceId: string, made: { start: Date; end: Date; eventLink: string | null }): Promise<BookingOutcome> {
    const confirmed: BookingOutcome = { status: 'confirmed', bookingId, start: made.start, end: made.end, repeated: false };
    const read = () => withWorkspace(workspaceId, (db) => db.booking.findUnique({ where: { id: bookingId } }));
    if ((await read())?.status === 'confirmed') return confirmed;
    try {
      const { count } = await withWorkspace(workspaceId, (db) =>
        db.booking.updateMany({ where: { id: bookingId, tenantId: workspaceId, status: 'failed', failureReason: 'abandoned' }, data: { status: 'confirmed', failureReason: null, eventLink: made.eventLink, settledAt: new Date() } }),
      );
      if (count > 0 || (await read())?.status === 'confirmed') return confirmed;
    } catch (error) {
      if (!isOverlapViolation(error)) throw error;
    }
    void this.alerts.send({
      kind: 'booking_event_without_booking',
      severity: 'critical',
      title: 'A calendar event was created for a booking that is not confirmed',
      fields: { workspace_id: workspaceId, booking_id: bookingId, event_id: eventIdFor(bookingId), starts_at: made.start.toISOString() },
    });
    return refused('abandoned', bookingId);
  }

  /**
   * Our rows that hold time in `[from, to)`, after asking the calendar about each: a
   * `pending` one becomes `confirmed` or, once it is too old for its event to still arrive,
   * `failed` (`abandoned`); a `confirmed` one whose event is gone becomes `cancelled`, and
   * one whose event the business moved follows it to its new time. What is returned still
   * holds time in `[from, to)`.
   *
   * The calendar is asked about all of them at once, so the step costs two requests'
   * deadlines at most however many rows there are (an event that is not found is followed
   * by a look at the calendar itself). Nothing is written unless every answer came.
   */
  private async settleHeld(access: CalendarAccess, from: Date, to: Date, timeoutMs: number): Promise<BookingRow[]> {
    const { workspaceId } = access;
    const rows = await withWorkspace(workspaceId, (db) =>
      db.booking.findMany({ where: { tenantId: workspaceId, calendarId: access.calendarId, status: { in: ['pending', 'confirmed'] }, startsAt: { lt: to }, endsAt: { gt: from } }, orderBy: { startsAt: 'asc' }, take: 10 }),
    );
    const events = await Promise.all(
      rows.map((row) => this.calendar.readingGoogle(access, () => this.google.eventExists(access.accessToken, access.calendarId, eventIdFor(row.id), timeoutMs))),
    );
    const still: BookingRow[] = [];
    for (const [i, row] of rows.entries()) {
      const event = events[i]!;
      if (!event) {
        if (mayStillArrive(row)) {
          still.push(row);
          continue;
        }
        if (row.status === 'pending') await this.settle(row.id, workspaceId, 'pending', { status: 'failed', failureReason: 'abandoned' });
        else await this.settle(row.id, workspaceId, 'confirmed', { status: 'cancelled' });
        continue;
      }
      if (row.status === 'pending') await this.settle(row.id, workspaceId, 'pending', { status: 'confirmed', eventLink: event.link });
      const moved = event.start !== null && event.end !== null && (event.start.getTime() !== row.startsAt.getTime() || event.end.getTime() !== row.endsAt.getTime());
      if (moved && (await this.follow(row, event.start!, event.end!)) && !(event.start! < to && event.end! > from)) continue;
      still.push(row);
    }
    return still;
  }

  /**
   * Moves a row to where its event now is. False = it could not be (the business put the
   * event on top of another booking of ours, which two rows cannot say), and the row keeps
   * holding its old time.
   */
  private async follow(row: BookingRow, start: Date, end: Date): Promise<boolean> {
    try {
      await withWorkspace(row.tenantId, (db) => db.booking.updateMany({ where: { id: row.id, tenantId: row.tenantId, status: { in: ['pending', 'confirmed'] } }, data: { startsAt: start, endsAt: end } }));
      return true;
    } catch (error) {
      if (!isOverlapViolation(error)) throw error;
      this.log.warn(`booking ${row.id}: its event was moved onto another booking; the row keeps its time`);
      return false;
    }
  }

  private async fail(bookingId: string, workspaceId: string, reason: BookingFailureReason): Promise<BookingOutcome> {
    await this.settle(bookingId, workspaceId, 'pending', { status: 'failed', failureReason: reason });
    return refused(reason, bookingId);
  }

  /** A refusal decided before the claim, kept as a row so the tool call has one answer. */
  private async recordRefusal(row: Omit<Prisma.BookingUncheckedCreateInput, 'status'>, reason: BookingFailureReason, input: BookInput, start: Date): Promise<BookingOutcome> {
    try {
      await withWorkspace(input.workspaceId, (db) => db.booking.create({ data: { ...row, status: 'failed', failureReason: reason, settledAt: new Date() } }));
      return refused(reason, row.id as string);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const twin = await this.findEarlier(input, start);
      return twin ? this.answerOf(twin, true) : refused(reason);
    }
  }

  /** Moves a row out of `from`, and only out of `from`: whoever settled it first is not overwritten. */
  private async settle(bookingId: string, workspaceId: string, from: 'pending' | 'confirmed', data: { status: 'confirmed' | 'failed' | 'cancelled'; eventLink?: string | null; failureReason?: BookingFailureReason }): Promise<boolean> {
    const { count } = await withWorkspace(workspaceId, (db) => db.booking.updateMany({ where: { id: bookingId, tenantId: workspaceId, status: from }, data: { ...data, settledAt: new Date() } }));
    return count > 0;
  }

  /**
   * One tool call books one time. Two invocations can reach us under one id (the id is read
   * from the transcript, and two made in one turn are both in it), so a request whose id
   * already belongs to a row at another time gets a key of its own time: a second attempt
   * with its own row, never the first one's answer. A retry of it derives the same key.
   */
  private async keyedByTime(input: BookInput, start: Date): Promise<BookInput> {
    const held = await withWorkspace(input.workspaceId, (db) => db.booking.findFirst({ where: { tenantId: input.workspaceId, toolCallId: input.toolCallId }, select: { startsAt: true } }));
    if (!held || held.startsAt.getTime() === start.getTime()) return input;
    return { ...input, toolCallId: `${input.toolCallId}@${start.toISOString()}` };
  }

  /** The row an earlier request left for this tool call, or for this call and time. */
  private async findEarlier(input: BookInput, start: Date): Promise<BookingRow | null> {
    return withWorkspace(input.workspaceId, async (db) => {
      const byToolCall = await db.booking.findFirst({ where: { tenantId: input.workspaceId, toolCallId: input.toolCallId } });
      if (byToolCall || !input.callId) return byToolCall;
      return db.booking.findFirst({ where: { tenantId: input.workspaceId, callId: input.callId, startsAt: start, status: { in: ['pending', 'confirmed'] } }, orderBy: { createdAt: 'asc' } });
    });
  }

  /** The answer an existing row gives. One still being made is waited for until `deadline`. */
  private async answerOf(row: BookingRow, repeated: boolean, deadline = Date.now() + BOOKING_REPEAT_WAIT_MS): Promise<BookingOutcome> {
    let current = row;
    while (current.status === 'pending' && Date.now() < deadline) {
      await sleep(REPEAT_POLL_MS);
      current = (await withWorkspace(row.tenantId, (db) => db.booking.findUnique({ where: { id: row.id } }))) ?? current;
    }
    if (current.status === 'confirmed') return { status: 'confirmed', bookingId: current.id, start: current.startsAt, end: current.endsAt, repeated };
    if (current.status === 'pending') return refused('calendar_unavailable', current.id);
    const stored = bookingFailureReason.safeParse(current.failureReason);
    return refused(stored.success ? stored.data : 'abandoned', current.id);
  }

  private async takeLock(key: string, token: string, answerBy?: number): Promise<boolean> {
    for (const deadline = Math.min(Date.now() + BOOKING_LOCK_WAIT_MS, answerBy ?? Number.POSITIVE_INFINITY); ; ) {
      if (await this.redis.acquireLock(key, token, BOOKING_LOCK_TTL_S)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(LOCK_POLL_MS);
    }
  }
}

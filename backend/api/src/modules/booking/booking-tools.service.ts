import { Injectable, Logger } from '@nestjs/common';
import { adminDb } from '@portal/db';
import {
  BOOKING_TOOL_MARGIN_MS,
  BOOKING_TOOL_TIMEOUT_MS,
  type BookAppointmentAnswer,
  type BookingFailureReason,
  type CheckAvailabilityAnswer,
  type SendInvitationAnswer,
  bookAppointmentArgs,
  bookingDetails,
  checkAvailabilityArgs,
  localClock,
  normaliseCallerId,
  offerTimes,
  sendInvitationArgs,
  toBookingPhone,
  spokenDay,
  spokenTime,
  wallTime,
  zonedInstant,
} from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import { TimeoutError, withTimeout } from '../../common/timeout';
import type { ToolCallFacts } from '../retell';
import { AvailabilityService } from './availability.service';
import { BookingSettingsService } from './booking-settings.service';
import { type TimeVerdict, timeVerdict } from './agreed-time';
import { BookingService } from './booking.service';
import { nameVerdict, sameName } from './caller-name';
import { readBackVerdict, spokenEmail } from './email-read-back';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How long past its own deadline a booking may run before the route answers for it. */
const BOOK_OVERRUN_MS = 300;

// Instructions to the model, which speaks in its own words. No provider, error or id:
// it may repeat any part of an answer to the caller (ADR 0050, finding 12).
const NOT_SET_UP = 'Appointments cannot be booked on this call. Say so, and offer to take a message so the team can call back.';
const NOT_CONFIRMED = 'The appointment is not confirmed. Tell the caller it is not confirmed yet and that the team will follow up to confirm it. Do not try again unless the caller asks.';
const CANNOT_CHECK = 'The calendar could not be read just now. Say you cannot see the free times at the moment, and offer to take a message so the team can call back.';

const SAY: Record<BookingFailureReason, string> = {
  slot_taken: 'That time has just been taken. Tell the caller, check availability again and offer another time.',
  not_a_slot: 'That is not a time that can be booked. Check availability for the date and offer one of the times it returns.',
  too_soon: 'That time is too soon to book. Check availability and offer a later time.',
  too_far: 'That date is too far ahead to book. Offer an earlier date.',
  booking_not_configured: NOT_SET_UP,
  calendar_not_connected: NOT_SET_UP,
  calendar_reconnect_required: NOT_SET_UP,
  calendar_not_selected: NOT_SET_UP,
  calendar_unavailable: NOT_CONFIRMED,
  calendar_rejected: NOT_CONFIRMED,
  busy: NOT_CONFIRMED,
  abandoned: NOT_CONFIRMED,
};

// 3 Dec: the agent took an address after "confirmed", promised an invitation and had no way to send one.
const INVITATION_NOT_SENT = 'The invitation could not be sent just now. Tell the caller the appointment itself is still booked, that the invitation could not be sent on this call and that the team will send it. Do not try again unless the caller asks.';
const NO_APPOINTMENT_TO_INVITE = 'There is no confirmed appointment on this call to send an invitation for. Book the appointment first with book_appointment, passing the email address there.';
const NOTHING_BOOKED = 'Nothing was sent: no appointment is booked on this call yet, so there is no invitation to send. Never tell the caller an invitation was sent or is being sent.';
const BOOK_WITH_WHAT_YOU_HAVE = 'Use the time the caller agreed to and the details you already have, and do not ask again for anything you already asked for: a phone number you stopped asking for is passed empty.';
/**
 * 4 Dec QA (call_9ba400935bbc9c9b0649879f8ca): the tool was called before anything was booked, once with the
 * address not yet said back and once after the caller's "Yes". The second answer said only "book first", and
 * the agent went back to ask for a phone number it had given up on. Each state now says what to do next.
 */
export function invitationBeforeBooking(verdict: ReturnType<typeof readBackVerdict>, email: string): SendInvitationAnswer {
  if (verdict === 'confirmed') return { status: 'not_sent', say: `${NOTHING_BOOKED} Book the appointment first: call book_appointment now, in this turn, with this email address. ${BOOK_WITH_WHAT_YOU_HAVE}` };
  const next = `When the caller says yes, call book_appointment with that address, not send_invitation. ${BOOK_WITH_WHAT_YOU_HAVE}`;
  return {
    status: 'confirm_first',
    spoken_email: spokenEmail(email),
    say:
      verdict === 'refused'
        ? `${NOTHING_BOOKED} The caller said that address is not right. Ask the caller to spell the email address once more, say it back one character at a time and ask whether it is right. ${next}`
        : `${NOTHING_BOOKED} The caller has not confirmed this address either. Say it back now exactly as spoken_email gives it, "${spokenEmail(email)}", and ask whether it is right. ${next} When the caller corrects it, say the corrected address back the same way first.`,
  };
}
const EMAIL_NOT_COMPLETE = 'The email address is not a complete address. Ask the caller to spell it once more, read it back, and send the invitation again.';
const ADDRESS_REFUSED = 'Nothing was sent: the caller said that address is not right. Ask the caller to spell the email address once more, say it back one character at a time, ask whether it is right, and call send_invitation only after the caller says yes.';
/** 3 Dec QA: an address heard in the caller's "No. It's …" was used with nothing said back. */
export function sayBackFirst(email: string): string {
  return `Nothing was sent yet: the caller has not confirmed this address. Say it back now exactly as spoken_email gives it, "${spokenEmail(email)}", and ask whether it is right. When the caller says yes, call send_invitation again with the same address. When the caller corrects it, say the corrected address back the same way first.`;
}
const notSent = (say: string): SendInvitationAnswer => ({ status: 'not_sent', say });

const SET_UP_CODES = new Set(['BOOKING_NOT_CONFIGURED', 'CALENDAR_NOT_CONNECTED', 'CALENDAR_RECONNECT_REQUIRED', 'CALENDAR_NOT_SELECTED', 'WORKSPACE_TIMEZONE_INVALID', 'NOT_CONFIGURED']);

const unavailable = (say: string, date?: string): CheckAvailabilityAnswer => ({ status: 'unavailable', ...(date ? { date } : {}), times: [], say });
const notConfirmed = (say: string): BookAppointmentAnswer => ({ status: 'not_confirmed', say });

const NOT_BOOKED_YET = 'Nothing is booked yet.';
/** 7 Dec QA: "Can you spell it again?" after the read-back, and the appointment was booked with an address the caller had not agreed to. */
export function emailBeforeBooking(verdict: Exclude<ReturnType<typeof readBackVerdict>, 'confirmed'>, email: string): BookAppointmentAnswer {
  const then = 'Call book_appointment again only after the caller has said yes to the address as you said it back. A caller who has no email address, or does not want to give one, is booked with an empty email.';
  if (verdict === 'refused') return { status: 'confirm_first', say: `${NOT_BOOKED_YET} The caller said that email address is not right. Ask the caller to spell it once more, say it back one character at a time and ask whether it is right. ${then}` };
  return {
    status: 'confirm_first',
    spoken_email: spokenEmail(email),
    say: `${NOT_BOOKED_YET} The caller has not said yes to this email address. Say it back now exactly as spoken_email gives it, "${spokenEmail(email)}", and ask whether it is right; when the caller asked you to repeat or spell it, that is the answer to give. When the caller corrects it, say the corrected address back the same way first. ${then}`,
  };
}
const NO_APPOINTMENT_ASKED = 'If the caller has not asked for an appointment on this call, do not book one: say nothing about an appointment or an invitation, and carry on with the steps of your instructions.';
const DETAILS_KEPT = 'Do not ask again for the name, the phone number or the email address you already have.';
/**
 * 8 Dec QA (call_142ac40d454877b61404319c70e): a caller who never asked for an appointment was booked for
 * 1 January at 9 AM, a day and time nobody had said, with no check_availability before it.
 */
export function timeBeforeBooking(verdict: Exclude<TimeVerdict, 'agreed'>, day: string, at: string): BookAppointmentAnswer {
  if (verdict === 'not_checked') {
    return { status: 'time_first', say: `${NOT_BOOKED_YET} No free time was offered for that date on this call, so there is no time to book. ${NO_APPOINTMENT_ASKED} If the caller did ask for one, ask which day they would like, call check_availability, offer the times it returns, and call book_appointment again only for the time the caller picks. ${DETAILS_KEPT}` };
  }
  if (verdict === 'not_offered') {
    return { status: 'time_first', say: `${NOT_BOOKED_YET} check_availability did not return that time on this call. ${NO_APPOINTMENT_ASKED} If the caller did ask for that time, call check_availability with that date and time, offer what it returns, and call book_appointment again only for the time the caller picks. ${DETAILS_KEPT}` };
  }
  return { status: 'time_first', day, spoken_time: at, say: `${NOT_BOOKED_YET} The caller has not picked or agreed to that time on this call. ${NO_APPOINTMENT_ASKED} If the caller did ask for an appointment, tell them ${day} at ${at} is free and ask whether they would like it, and call book_appointment again only after they say yes. ${DETAILS_KEPT}` };
}
/** 7 Dec QA: "May I have your full name?" / "Yeah.", and the appointment was booked under the first part of the email address. */
export const NAME_FIRST: BookAppointmentAnswer = {
  status: 'name_first',
  say: `${NOT_BOOKED_YET} The caller has not said that name on this call: a name is never taken from an email address or made up. Ask the caller for their full name now, say it back and ask whether it is right, then call book_appointment again with the name they said. If the caller gives no name this time either, call book_appointment with an empty name.`,
};

interface Origin {
  workspaceId: string;
  agentId: string | null;
}

/**
 * ADR 0050: the agent's tools. Nothing throws to the route, and each answers
 * `BOOKING_TOOL_MARGIN_MS` ahead of the platform's timeout, past which the model is handed an error text.
 */
@Injectable()
export class BookingToolsService {
  private readonly log = new Logger(BookingToolsService.name);

  constructor(
    private readonly settings: BookingSettingsService,
    private readonly availability: AvailabilityService,
    private readonly bookings: BookingService,
  ) {}

  async checkAvailability(facts: ToolCallFacts, receivedAt: number): Promise<CheckAvailabilityAnswer> {
    const answerBy = receivedAt + BOOKING_TOOL_TIMEOUT_MS.check_availability - BOOKING_TOOL_MARGIN_MS;
    const args = checkAvailabilityArgs.safeParse(facts.args);
    if (!args.success) return unavailable('That was not a date. Ask the caller which day they would like, then check again with the date as YYYY-MM-DD.');
    const { date, time } = args.data;
    const language = callLanguage(facts);
    try {
      const origin = await this.origin(facts);
      if (!origin) return unavailable(NOT_SET_UP, date);
      const left = Math.max(1, answerBy - Date.now());
      const free = await withTimeout(left, () => this.availability.onDate(origin.workspaceId, date, new Date(), left));
      const day = spokenDay(date, language);
      if (free.minutes.length === 0) return { status: 'ok', date, day, times: [], say: `There are no free times on ${day}. Say so and offer to check another date.` };
      const wanted = time === undefined ? undefined : Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
      const offered = offerTimes(free.minutes, wanted);
      const spoken = offered.map((minutes) => spokenTime(minutes, language));
      const requestedFree = wanted === undefined ? undefined : free.minutes.includes(wanted);
      return {
        status: 'ok',
        date,
        day,
        times: offered.map(wallTime),
        spoken_times: spoken,
        ...(requestedFree === undefined ? {} : { requested_free: requestedFree }),
        ...(free.minutes.length > offered.length ? { more: true } : {}),
        say: availabilitySay(day, spoken, requestedFree),
      };
    } catch (error) {
      if (error instanceof AppError && SET_UP_CODES.has(error.code)) return unavailable(NOT_SET_UP, date);
      this.log.warn(`check_availability ${facts.callId ?? 'no call id'}: ${describe(error)}`);
      return unavailable(CANNOT_CHECK, date);
    }
  }

  async book(facts: ToolCallFacts, receivedAt: number): Promise<BookAppointmentAnswer> {
    const answerBy = receivedAt + BOOKING_TOOL_TIMEOUT_MS.book_appointment - BOOKING_TOOL_MARGIN_MS;
    const args = bookAppointmentArgs.safeParse(facts.args);
    if (!args.success) return notConfirmed(argsProblem(args.error.issues[0]?.path[0]));
    // Without the tool call id a retry could not be told from a second booking, so nothing is booked.
    if (!facts.toolCallId) {
      this.log.error(`book_appointment ${facts.callId ?? 'no call id'}: no tool call id in the request; refused`);
      return notConfirmed(NOT_CONFIRMED);
    }
    const { date, time, email, notes } = args.data;
    const language = callLanguage(facts);
    const timing = timeVerdict(facts.calls, facts.turns, date, time, language);
    if (timing !== 'agreed') {
      this.log.log(`book_appointment ${facts.callId ?? 'no call id'}: held back, time ${timing}`);
      return timeBeforeBooking(timing, spokenDay(date, language), spokenTime(Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), language));
    }
    // A name the caller never said is asked for once; passed again, the appointment is booked without it.
    const unsaid = args.data.name !== '' && nameVerdict(facts.turns, args.data.name) === 'not_said';
    if (unsaid && !facts.earlier.some((made) => sameName(made.name, args.data.name))) {
      this.log.log(`book_appointment ${facts.callId ?? 'no call id'}: held back, the name was not said by the caller`);
      return NAME_FIRST;
    }
    const name = unsaid ? '' : args.data.name;
    if (email) {
      const verdict = readBackVerdict(facts.turns, email, Number.POSITIVE_INFINITY);
      if (verdict !== 'confirmed') {
        this.log.log(`book_appointment ${facts.callId ?? 'no call id'}: held back, address ${verdict}`);
        return emailBeforeBooking(verdict, email);
      }
    }
    try {
      const origin = await this.origin(facts);
      if (!origin) return notConfirmed(NOT_SET_UP);
      const context = await this.settings.context(origin.workspaceId);
      if (!context.timezoneValid || !context.settings) return notConfirmed(NOT_SET_UP);
      const start = zonedInstant(date, Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), context.timezone);
      if (start === null) return notConfirmed(SAY.not_a_slot);
      // A fragment the agent gave up on is no number: the line the caller is on is kept instead, when there is one.
      const phone = (args.data.phone ? toBookingPhone(args.data.phone, context.country) : null) ?? callerNumber(facts);
      const details = bookingDetails.safeParse({ start: new Date(start).toISOString(), name, ...(email ? { email } : {}), ...(phone ? { phone } : {}), ...(notes ? { notes } : {}) });
      if (!details.success) return notConfirmed(argsProblem(details.error.issues[0]?.path[0]));

      const outcome = await withTimeout(Math.max(1, answerBy - Date.now()) + BOOK_OVERRUN_MS, () =>
        this.bookings.book({
          workspaceId: origin.workspaceId,
          details: details.data,
          answerBy,
          toolCallId: facts.toolCallId!,
          callId: facts.callId,
          agentId: origin.agentId,
          source: facts.metadata.test === true ? 'test' : 'call',
        }),
      );
      if (outcome.status === 'not_confirmed') return notConfirmed(SAY[outcome.reason]);
      // The time the booking holds, which is what the caller is told: never the request's own words.
      const booked = localClock(outcome.start, context.timezone);
      const bookedDate = booked?.date ?? date;
      const bookedMinutes = booked ? booked.minutes : Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
      const day = spokenDay(bookedDate, callLanguage(facts));
      const at = spokenTime(bookedMinutes, callLanguage(facts));
      return {
        status: 'confirmed',
        date: bookedDate,
        time: wallTime(bookedMinutes),
        day,
        spoken_time: at,
        say: confirmedSay(day, at, Boolean(email), name === ''),
      };
    } catch (error) {
      // A booking still running past the deadline finishes on its own, and its row says how (decision 6).
      if (!(error instanceof TimeoutError)) this.log.error(`book_appointment ${facts.callId ?? 'no call id'}: ${describe(error)}`);
      return notConfirmed(NOT_CONFIRMED);
    }
  }

  /** An email address given after the appointment was booked: the calendar adds the guest and emails the invitation. */
  async invite(facts: ToolCallFacts, receivedAt: number): Promise<SendInvitationAnswer> {
    const answerBy = receivedAt + BOOKING_TOOL_TIMEOUT_MS.send_invitation - BOOKING_TOOL_MARGIN_MS;
    const args = sendInvitationArgs.safeParse(facts.args);
    if (!args.success) return notSent(EMAIL_NOT_COMPLETE);
    if (!facts.callId) return notSent(INVITATION_NOT_SENT);
    const { email } = args.data;
    const verdict = readBackVerdict(facts.turns, email);
    try {
      const origin = await this.origin(facts);
      if (!origin) return notSent(INVITATION_NOT_SENT);
      if (!(await this.bookings.hasConfirmed(origin.workspaceId, facts.callId))) {
        this.log.log(`send_invitation ${facts.callId}: nothing booked yet, address ${verdict}`);
        return invitationBeforeBooking(verdict, email);
      }
      if (verdict !== 'confirmed') {
        this.log.log(`send_invitation ${facts.callId}: held back, ${verdict}`);
        return { status: 'confirm_first', spoken_email: spokenEmail(email), say: verdict === 'refused' ? ADDRESS_REFUSED : sayBackFirst(email) };
      }
      const outcome = await withTimeout(Math.max(1, answerBy - Date.now()), () => this.bookings.invite({ workspaceId: origin.workspaceId, callId: facts.callId!, email, answerBy }));
      if (outcome.status === 'not_sent') return notSent(outcome.reason === 'no_booking' ? NO_APPOINTMENT_TO_INVITE : INVITATION_NOT_SENT);
      return { status: 'sent', say: invitationSentSay() };
    } catch (error) {
      if (!(error instanceof TimeoutError)) this.log.error(`send_invitation ${facts.callId}: ${describe(error)}`);
      return notSent(INVITATION_NOT_SENT);
    }
  }

  /** Whose call this is: the metadata we minted it with, else the platform agent (a fail-open call has no metadata, ADR 0011 §2). */
  private async origin(facts: ToolCallFacts): Promise<Origin | null> {
    const tenantId = facts.metadata.tenant_id;
    const agentId = facts.metadata.agent_id;
    if (typeof tenantId === 'string' && UUID_RE.test(tenantId)) {
      return { workspaceId: tenantId, agentId: typeof agentId === 'string' && UUID_RE.test(agentId) ? agentId : null };
    }
    if (!facts.platformAgentId) return null;
    const agent = await adminDb.agent.findFirst({ where: { retellAgentId: facts.platformAgentId, deletedAt: null }, select: { id: true, tenantId: true } });
    return agent ? { workspaceId: agent.tenantId, agentId: agent.id } : null;
  }
}

/** The call's language, from its variables (`callVariables()`): how a date and a time are said. */
function callLanguage(facts: ToolCallFacts): string | undefined {
  const value = facts.variables.primary_language;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const SAY_AS_WRITTEN = 'Say the day and the times exactly as written here. The date and times fields are written for book_appointment only: never read them aloud.';

/** What the agent is told to do with the times it was handed (2 Dec QA: every free time read out in one turn). */
export function availabilitySay(day: string, spoken: readonly string[], requestedFree: boolean | undefined): string {
  const list = spoken.join(', ');
  if (requestedFree === true) return `The time the caller asked for, ${spoken[0]} on ${day}, is free. Offer it. ${SAY_AS_WRITTEN}`;
  const lead = requestedFree === false ? `The time the caller asked for is not free on ${day}. The nearest free times are ${list}.` : `Free times on ${day} include ${list}.`;
  return `${lead} Offer only these, in one short sentence, and ask which suits. When none suits, ask what time the caller would prefer and check again with that time. ${SAY_AS_WRITTEN}`;
}

/** 2 Dec QA: "confirmed … Someone from the team will text to confirm", and "anything else?" with the goodbye in one turn. */
export function confirmedSay(day: string, at: string, invitation: boolean, noName = false): string {
  return [
    `The appointment is booked and confirmed for ${day} at ${at}. Tell the caller${invitation ? ', and that an invitation is on its way to their email address' : ''}.`,
    ...(noName ? ['It is booked without a name: tell the caller the team will confirm their name with them, and do not ask for it again.'] : []),
    'Nobody needs to confirm it again: never say the team will confirm, call or text about it.',
    'Then ask whether there is anything else, and stop there: wait for the answer before any goodbye.',
  ].join(' ');
}

/** 3 Dec QA: the address was asked about four more times after the caller's "Yes". */
export function invitationSentSay(): string {
  return 'The invitation is on its way to that email address. Tell the caller in one short sentence, without saying the address again. Then ask whether there is anything else, and stop there.';
}

const CALLER_ID = /^\+\d{7,15}$/;

/**
 * The number the caller is on, from the call's own variables (`callVariables()`); empty on a
 * browser call. A withheld caller ID arrives as a word ("anonymous"), which is no number to call back.
 */
function callerNumber(facts: ToolCallFacts): string | undefined {
  const value = facts.variables.caller_number;
  if (typeof value !== 'string' || /[a-z]/i.test(value)) return undefined;
  const number = normaliseCallerId(value);
  return CALLER_ID.test(number) ? number : undefined;
}

function argsProblem(field: unknown): string {
  if (field === 'email') return 'The email address is not a complete address. Ask the caller to spell it again, read it back, then book again. If they have none, book without an email.';
  return 'The date or the time is missing or not in the right form. Check availability for the date, then book one of the times it returns.';
}

/** An error for a log line: its class and message, never a request body. */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'unknown error';
}

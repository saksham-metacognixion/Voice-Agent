import { localClock, wallTime } from '@portal/schemas';

/*
 * ADR 0050, after the call: which attempts the business should hear about, whether the
 * agent claimed a booking that does not exist, and the email. Pure, so each rule is tested alone.
 */

export interface AttemptRow {
  id: string;
  status: 'pending' | 'confirmed' | 'failed' | 'cancelled';
  startsAt: Date;
  createdAt: Date;
  settledAt: Date | null;
  callerName: string;
  callerPhone: string | null;
  callerEmail: string | null;
  failureReason: string | null;
}

export interface FollowUp {
  /** Asked for and not booked: someone should call the person back. */
  notBooked: AttemptRow[];
  /** In the calendar, but the caller heard "not confirmed" (ADR 0050, decision 6). */
  bookedLate: AttemptRow[];
  /** Still not known: the calendar could not be asked. */
  unknown: AttemptRow[];
}

/**
 * The attempts confirmed only after the caller had hung up, who therefore heard "not
 * confirmed": the ones this run settled, and the ones settled since the call ended by an
 * earlier run or by another caller's booking. Read from the rows, so a second run agrees with the first.
 */
export function lateBookings(rows: readonly AttemptRow[], callEndedAt: Date | null, settledNow: readonly string[]): string[] {
  const now = new Set(settledNow);
  const afterCall = (row: AttemptRow) => callEndedAt !== null && row.settledAt !== null && row.settledAt.getTime() > callEndedAt.getTime();
  return rows.filter((row) => row.status === 'confirmed' && (now.has(row.id) || afterCall(row))).map((row) => row.id);
}

/**
 * What a call's attempts leave to follow up. An attempt that failed is dropped once the
 * same call got a booking confirmed after it: the caller left with an appointment.
 */
export function followUpOf(rows: readonly AttemptRow[], lateIds: readonly string[]): FollowUp {
  const late = new Set(lateIds);
  const heardConfirmed = rows.filter((row) => row.status === 'confirmed' && !late.has(row.id));
  const settledLater = (row: AttemptRow) => heardConfirmed.some((ok) => ok.createdAt.getTime() >= row.createdAt.getTime());
  const oncePerTime = (list: AttemptRow[]) => [...new Map(list.map((row) => [row.startsAt.getTime(), row])).values()];
  const open = rows.filter((row) => (row.status === 'failed' || row.status === 'pending') && !settledLater(row));
  const lateTimes = new Set(rows.filter((row) => late.has(row.id)).map((row) => row.startsAt.getTime()));
  return {
    bookedLate: rows.filter((row) => late.has(row.id)),
    notBooked: oncePerTime(open.filter((row) => row.status === 'failed' && !lateTimes.has(row.startsAt.getTime()))),
    unknown: oncePerTime(open.filter((row) => row.status === 'pending')),
  };
}

// French only with its accent: "je confirme votre numéro" is the agent checking a detail.
const CLAIM = /\b(?:confirmed|booked)\b|(?:confirm|r[ée]serv)ée?s?(?![a-zà-ÿ])|تم (?:ال)?حجز|تم تأكيد|مؤكد/gi;
// "not confirmed", "once it is confirmed", "will be booked", "to get it booked": said just before the word, it is no claim.
const NOT_A_CLAIM = /n['’]t\b|\b(?:not|never|cannot|unable|once|when|if|until|whether|will|would|can|could)\b|\bto (?:be|get|have)\b|\b(?:pas|sera|seront|quand|si|que)\b|لم|لن|ليس|غير|عندما|سوف|إذا/i;
const BEFORE_CHARS = 28;
// "already booked", "fully booked", "we're booked": the time is taken, which is how the agent turns a caller down.
const TAKEN = /\b(?:already|fully|completely|all|d[ée]j[àa]|complètement)\s+$|\bwe(?:['’]re| are)\s+$/i;
const TIME_IS = /\b(?:time|slot|spot|hour|one|cr[ée]neau|plage|heure)\s+(?:is|are|was|were|has been|est|sont|[ée]tait)\s+$/i;
const APPOINTMENT = /\b(?:appointment|booking|reservation|visit|rendez-vous|r[ée]servation)\b|موعد|حجز/i;
// "I've confirmed your email address": a detail was confirmed, not the appointment.
const A_DETAIL = /^\s+(?:that\s+)?(?:(?:your|the|my|votre|vos|le|la|les)\s+|l['’])?(?:\S+\s+){0,2}?(?:number|phone|email|e-mail|address|name|spelling|details|information|num[ée]ro|t[ée]l[ée]phone|courriel|adresse|nom|coordonn[ée]es)\b|^\s*(?:رقم|بريد|عنوان|اسم)/i;

/**
 * True when an agent turn says, as a fact, that an appointment is booked or confirmed.
 * No claim: a negation, a condition or a future just before the word, a time that is
 * "already booked", or a detail (a number, an address) that was confirmed.
 */
export function claimsBooking(agentTurns: readonly string[]): boolean {
  for (const turn of agentTurns) {
    for (const sentence of turn.split(/[.!?؟\n]+/)) {
      for (const match of sentence.matchAll(CLAIM)) {
        const before = sentence.slice(0, match.index);
        const after = sentence.slice(match.index + match[0].length);
        if (NOT_A_CLAIM.test(before.slice(-BEFORE_CHARS))) continue;
        if (TAKEN.test(before) || A_DETAIL.test(after)) continue;
        if (TIME_IS.test(before) && !APPOINTMENT.test(before)) continue;
        return true;
      }
    }
  }
  return false;
}

/** The agent's turns of a stored transcript: `transcript_object` when it is there, else the text's `Agent:` lines. */
export function agentUtterances(json: unknown, text: string | null | undefined): string[] {
  if (Array.isArray(json)) {
    const turns = json
      .map((u) => (u && typeof u === 'object' ? (u as { role?: unknown; content?: unknown }) : null))
      .filter((u): u is { role: string; content: string } => u?.role === 'agent' && typeof u.content === 'string')
      .map((u) => u.content.trim())
      .filter(Boolean);
    if (turns.length) return turns;
  }
  return (text ?? '')
    .split(/\r?\n/)
    .map((line) => /^(?:agent|assistant)\s*:\s*(.*)$/i.exec(line.trim())?.[1]?.trim() ?? '')
    .filter(Boolean);
}

const WHY: Record<string, string> = {
  slot_taken: 'the time was no longer free',
  calendar_unavailable: 'the calendar did not answer in time',
  calendar_rejected: 'the calendar refused the appointment',
  calendar_not_connected: 'no calendar is connected',
  calendar_reconnect_required: 'the calendar needs to be reconnected',
  calendar_not_selected: 'no calendar is chosen for appointments',
  booking_not_configured: 'appointment settings are not saved yet',
  busy: 'another booking was being made at the same moment',
  abandoned: 'the booking was cut off before it reached the calendar',
};

function when(at: Date, timeZone: string): string {
  const clock = localClock(at, timeZone);
  return clock ? `${clock.date} at ${wallTime(clock.minutes)}` : at.toISOString();
}

function person(row: AttemptRow): string {
  return [row.callerName, row.callerPhone, row.callerEmail].filter(Boolean).join(', ');
}

export interface FollowUpEmailInput {
  businessName: string;
  recipientName: string | null;
  timeZone: string;
  followUp: FollowUp;
  /** The agent said an appointment was booked on a call with no confirmed booking. */
  falseClaim: boolean;
  callUrl: string;
}

/** The email to the business. Null when the call left nothing to follow up. */
export function followUpEmail(input: FollowUpEmailInput): { subject: string; text: string } | null {
  const { notBooked, bookedLate, unknown } = input.followUp;
  if (!notBooked.length && !bookedLate.length && !unknown.length && !input.falseClaim) return null;
  const lines = [`Hi ${input.recipientName ?? 'there'},`, ''];
  if (notBooked.length) {
    lines.push('A caller asked your agent for an appointment and it was not booked. They were told it is not confirmed and that you would follow up:', '');
    for (const row of notBooked) lines.push(`- ${person(row)}: ${when(row.startsAt, input.timeZone)} (${WHY[row.failureReason ?? ''] ?? 'the booking did not go through'})`);
    lines.push('');
  }
  if (bookedLate.length) {
    lines.push('This appointment is in your calendar, but the caller was told it was not confirmed, because the calendar answered late. Please let them know it is booked:', '');
    for (const row of bookedLate) lines.push(`- ${person(row)}: ${when(row.startsAt, input.timeZone)}`);
    lines.push('');
  }
  if (unknown.length) {
    lines.push('We could not check whether this appointment reached your calendar. Please look at that time in your calendar, then contact the caller:', '');
    for (const row of unknown) lines.push(`- ${person(row)}: ${when(row.startsAt, input.timeZone)}`);
    lines.push('');
  }
  if (input.falseClaim) lines.push('On this call the agent said an appointment was booked, and no appointment was made. Please listen to the call and contact the caller.', '');
  lines.push(`Times are in ${input.timeZone}.`, '', input.callUrl);
  const subject = notBooked.length || unknown.length || input.falseClaim ? `${input.businessName}: an appointment needs your follow-up` : `${input.businessName}: an appointment was booked after the call`;
  return { subject, text: lines.join('\n') };
}

/** The caller's own email, when a booking they asked for was not confirmed (decided 1 Dec: the caller hears it in writing too). */
export interface CallerEmailInput {
  businessName: string;
  timeZone: string;
  /** The agent's main language on the call; anything but French or Arabic reads English. */
  language: string;
  followUp: FollowUp;
}

const CALLER_COPY = {
  en: {
    locale: 'en-CA',
    subject: (b: string) => `Your appointment with ${b} is not confirmed yet`,
    body: (n: string, b: string, w: string) => [n ? `Hello ${n},` : 'Hello,', '', `You asked for an appointment with ${b} on ${w}. It is not confirmed yet.`, `${b} will contact you to confirm a time.`, '', 'You do not need to reply to this email.'],
  },
  fr: {
    locale: 'fr-CA',
    subject: (b: string) => `Votre rendez-vous avec ${b} n’est pas encore confirmé`,
    body: (n: string, b: string, w: string) => [n ? `Bonjour ${n},` : 'Bonjour,', '', `Vous avez demandé un rendez-vous avec ${b} le ${w}. Il n’est pas encore confirmé.`, `${b} communiquera avec vous pour confirmer une plage.`, '', 'Vous n’avez pas à répondre à ce courriel.'],
  },
  ar: {
    locale: 'ar-u-nu-latn',
    subject: (b: string) => `موعدك مع ${b} لم يُؤكَّد بعد`,
    body: (n: string, b: string, w: string) => [n ? `مرحبًا ${n}،` : 'مرحبًا،', '', `طلبت موعدًا مع ${b} في ${w}. لم يُؤكَّد الموعد بعد.`, `سيتواصل معك ${b} لتأكيد الوقت.`, '', 'لا حاجة للرد على هذه الرسالة.'],
  },
} as const;

/**
 * Null when there is nobody to write to. Only an attempt that was not booked and carries an
 * address: a booking found in the calendar late already had the calendar's own invitation.
 */
export function callerFollowUpEmail(input: CallerEmailInput): { to: string; subject: string; text: string } | null {
  const row = [...input.followUp.notBooked, ...input.followUp.unknown].reverse().find((r) => r.callerEmail);
  if (!row?.callerEmail) return null;
  const base = input.language.slice(0, 2).toLowerCase();
  const copy = CALLER_COPY[base === 'fr' || base === 'ar' ? base : 'en'];
  let when: string;
  try {
    when = new Intl.DateTimeFormat(copy.locale, { timeZone: input.timeZone, dateStyle: 'full', timeStyle: 'short' }).format(row.startsAt);
  } catch {
    when = row.startsAt.toISOString();
  }
  return { to: row.callerEmail, subject: copy.subject(input.businessName), text: copy.body(row.callerName, input.businessName, when).join('\n') };
}

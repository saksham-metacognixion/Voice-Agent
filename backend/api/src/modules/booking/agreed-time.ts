import type { ToolCallMade, ToolCallTurn } from '../retell';

/*
 * 8 Dec, staging (call_142ac40d454877b61404319c70e): a caller who wanted to buy, and never
 * asked for an appointment, said "I want to start next month". The agent asked for an email
 * address "to send the invitation to" and called book_appointment for 1 January at 9 AM with
 * no check_availability before it. No time had been offered and the caller had agreed to
 * none; the event went into the calendar and the caller got the invitation.
 *
 * The rules ask for a time the calendar returned and the caller picked; this checks both
 * happened on the call. A booking is made only for a time check_availability returned for
 * that date, and only once the caller has said the time or answered an agent turn that said it.
 */

export type TimeVerdict = 'agreed' | 'not_checked' | 'not_offered' | 'not_agreed';

const HOUR_WORDS = ['twelve', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];
const MINUTE_WORDS: Readonly<Record<number, string>> = { 15: 'fifteen', 30: 'thirty', 45: 'fortyfive' };
/** A caller's reply that opens with one of these turned the offer down. */
const NO_WORDS = new Set(['no', 'nope', 'nah', 'non']);

/** What was said with the spaces taken out and every other sign made a break: "at 9 a.m., or 2 PM" → `at9am|or2pm`. */
const squeezed = (text: string) =>
  text
    .toLowerCase()
    .replace(/\b([ap])\.\s?m\b\.?/g, '$1m')
    .replace(/['’]/g, '')
    .replace(/\s+/g, '')
    .replace(/[^\p{L}\d:]+/gu, '|');

/**
 * The ways a time is written in a transcript, squeezed. Null for a language whose times this
 * cannot read (Arabic digits and day periods, Spanish "a las nueve"): no reason to refuse there.
 */
export function timeForms(minutes: number, language?: string): string[] | null {
  const base = (language ?? 'en').toLowerCase().split('-')[0];
  const hour = Math.floor(minutes / 60) % 24;
  const minute = minutes % 60;
  const mm = String(minute).padStart(2, '0');
  if (base === 'en') {
    const h12 = hour % 12 === 0 ? 12 : hour % 12;
    const word = HOUR_WORDS[hour % 12]!;
    const half = hour < 12 ? 'am' : 'pm';
    const forms = [`${h12}:${mm}`, `${hour}:${mm}`, `${String(hour).padStart(2, '0')}:${mm}`];
    if (minute === 0) forms.push(`${h12}${half}`, `${word}${half}`, `${h12}oclock`, `${word}oclock`, ...(hour === 12 ? ['noon'] : []));
    else forms.push(`${h12}${mm}${half}`, ...(MINUTE_WORDS[minute] ? [`${word}${MINUTE_WORDS[minute]}`, `${h12}${MINUTE_WORDS[minute]}`] : []));
    return forms;
  }
  if (base === 'fr') {
    const forms = [`${hour}:${mm}`, `${String(hour).padStart(2, '0')}:${mm}`];
    if (minute === 0) forms.push(`${hour}h`, `${hour}heure`, `${hour}heures`, `${hour}h00`, ...(hour === 12 ? ['midi'] : []));
    else forms.push(`${hour}h${mm}`, `${hour}heure${mm}`, `${hour}heures${mm}`);
    return forms;
  }
  return null;
}

/** Whether the text names the time: a form with no digit or colon right before it ("9am" is not in "19am") and, where it ends in the hour, no digit right after ("14h" is not in "14h30"). */
function names(text: string, forms: readonly string[]): boolean {
  const said = squeezed(text);
  return forms.some((form) => {
    for (let at = said.indexOf(form); at !== -1; at = said.indexOf(form, at + 1)) {
      const before = said[at - 1] ?? '';
      const after = said[at + form.length] ?? '';
      if (!/[\d:]/.test(before) && !(/(\d|h|heures?)$/.test(form) && /\d/.test(after))) return true;
    }
    return false;
  });
}

const opensWithNo = (reply: string) => NO_WORDS.has((reply.toLowerCase().match(/\p{L}+/u) ?? [''])[0]!);

/**
 * Whether this date and time may be booked on this call.
 * `not_checked`: check_availability was never called for the date. `not_offered`: every answer
 * it gave for the date is in the transcript and none holds the time. `not_agreed`: the caller
 * neither said the time nor answered an agent turn that said it with anything but a "no".
 * An answer missing from the transcript, or a language `timeForms` cannot read, refuses nothing.
 */
export function timeVerdict(calls: readonly ToolCallMade[], turns: readonly ToolCallTurn[], date: string, time: string, language?: string): TimeVerdict {
  const checks = calls.filter((call) => call.name === 'check_availability' && (call.result?.date ?? call.args.date) === date);
  if (checks.length === 0) return 'not_checked';
  const answers = checks.map((check) => (Array.isArray(check.result?.times) ? (check.result.times as unknown[]) : null));
  if (answers.every((times) => times !== null) && !answers.some((times) => times!.includes(time))) return 'not_offered';
  const forms = timeForms(Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), language);
  if (!forms) return 'agreed';
  for (const [i, turn] of turns.entries()) {
    if (!names(turn.content, forms)) continue;
    if (turn.role === 'user') return 'agreed';
    const reply = turns.slice(i + 1).find((later) => later.role === 'user');
    if (reply && !opensWithNo(reply.content)) return 'agreed';
  }
  return 'not_agreed';
}

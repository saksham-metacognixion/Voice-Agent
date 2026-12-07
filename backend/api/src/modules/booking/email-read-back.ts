import type { ToolCallTurn } from '../retell';

/*
 * 3 Dec, staging: the caller said an address, the agent said back another one (the digits
 * were missing), the caller said "No. No. It's …", and the agent sent the invitation to what
 * it heard in that reply, with nothing said back. The address did not exist, so it bounced;
 * one that exists would have received the caller's name and appointment.
 *
 * The rule asks for the read-back; this checks it happened. An address is used only when the
 * agent said that address back on this call and the caller's next reply was not a "no".
 * Otherwise the tool hands the agent the address to say, character by character, so the
 * second attempt is a read-back of exactly what will be sent.
 *
 * 7 Dec, staging (call_db04abff870aaf8fe78e1522313): the agent said back an address with a
 * dot the caller had not said, the caller asked "Can you spell it again?", and the agent
 * booked with it. A reply that is not a "no" used to count as agreement; now only a "yes"
 * does, and book_appointment asks the same question of its email argument.
 */

export type ReadBackVerdict = 'confirmed' | 'not_said_back' | 'refused' | 'unanswered';

/** What a speaker says for a sign in an address. Dropped before comparing: the letters and digits are the address. */
const SIGN_WORDS = new Set(['dot', 'period', 'point', 'punto', 'underscore', 'dash', 'hyphen', 'tiret', 'guion', 'plus', 'نقطه', 'نقطة']);
const AT_WORDS = new Set(['at', 'arobase', 'arroba']);
const DIGIT_WORDS: Readonly<Record<string, string>> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  zéro: '0', un: '1', deux: '2', trois: '3', quatre: '4', cinq: '5', sept: '7', huit: '8', neuf: '9',
  cero: '0', uno: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7', ocho: '8', nueve: '9',
};
/** A reply that opens with one of these turned the read-back down. */
const NO_WORDS = new Set(['no', 'nope', 'non', 'nah', 'wrong', 'incorrect', 'لا']);
/** Anywhere in the reply, these turn it down: "that's not right". */
const NOT_WORDS = new Set(['not', 'wrong', 'incorrect', 'pas', 'faux']);
/** A reply holding one of these, and none of the above, agreed. Anything else (a question, a new spelling) is no answer yet. */
const YES_WORDS = new Set([
  'yes', 'yeah', 'yep', 'yup', 'ya', 'yea', 'correct', 'right', 'exactly', 'ok', 'okay', 'sure', 'perfect', 'good', 'great', 'fine', 'absolutely', 'indeed', 'mhm', 'mhmm', 'aye',
  'oui', 'ouais', 'exact', 'exactement', 'parfait', 'accord', 'si', 'sí', 'claro', 'correcto', 'vale', 'نعم', 'ايوه', 'أيوه', 'صح', 'تمام', 'صحيح',
]);
/** How far back a read-back still counts: the agent's last few turns, not the whole call. */
const AGENT_TURNS_BACK = 4;

const easternDigits = (text: string) => text.replace(/[٠-٩۰-۹]/g, (d) => String((d.charCodeAt(0) - 0x0660) % 0x90));
const words = (text: string): string[] => easternDigits(text).toLowerCase().replace(/@/g, ' at ').match(/[\p{L}]+|\d/gu) ?? [];

/** The letters and digits of what was said, in order, with "at" kept as the one landmark: "s k y 4 at g mail dot com" → `sky4@gmailcom`. */
function saidCharacters(text: string): string[] {
  return words(text)
    .filter((word) => !SIGN_WORDS.has(word))
    .map((word) => (AT_WORDS.has(word) ? '@' : (DIGIT_WORDS[word] ?? word)));
}

/** Whether the address is in what was said, starting and ending where a word does: "gmail dot com" does not hold `gmail.co`. */
function holds(said: readonly string[], wanted: string): boolean {
  for (let from = 0; from < said.length; from++) {
    let joined = '';
    for (let to = from; to < said.length && joined.length < wanted.length; to++) joined += said[to];
    if (joined === wanted) return true;
  }
  return false;
}

/** An address reduced the same way: `sky.test411@gmail.com` → `skytest411@gmailcom`. */
function addressCharacters(email: string): string {
  const at = email.lastIndexOf('@');
  const strip = (part: string) => part.toLowerCase().replace(/[^\p{L}\d]/gu, '');
  return `${strip(email.slice(0, at))}@${strip(email.slice(at + 1))}`;
}

/**
 * Whether the agent said this address back and the caller let it stand. The newest of the
 * agent's last turns that holds the whole address is the read-back; the caller's reply right
 * after it decides: a yes is `confirmed`, a no `refused`, anything else `unanswered`. No reply
 * yet (the agent asked and sent in one breath) is `not_said_back`.
 * Spelled letter by letter, a read-back of "skytest" also holds "test": the letters are compared, not where the spelling began.
 */
export function readBackVerdict(turns: readonly ToolCallTurn[], email: string, agentTurnsBack = AGENT_TURNS_BACK): ReadBackVerdict {
  const wanted = addressCharacters(email);
  let agentTurns = 0;
  for (let i = turns.length - 1; i >= 0 && agentTurns < agentTurnsBack; i--) {
    const turn = turns[i]!;
    if (turn.role !== 'agent') continue;
    agentTurns++;
    if (!holds(saidCharacters(turn.content), wanted)) continue;
    const reply = turns.slice(i + 1).find((later) => later.role === 'user');
    if (!reply) return 'not_said_back';
    return replyVerdict(reply.content);
  }
  return 'not_said_back';
}

/** What the caller's reply to a read-back says: yes, no, or neither. */
function replyVerdict(reply: string): 'confirmed' | 'refused' | 'unanswered' {
  const said = (easternDigits(reply).toLowerCase().match(/[\p{L}]+/gu) ?? []) as string[];
  if (said.length === 0) return 'unanswered';
  if (NO_WORDS.has(said[0]!) || said.some((word) => NOT_WORDS.has(word))) return 'refused';
  if (reply.includes('?')) return 'unanswered';
  return said.some((word) => YES_WORDS.has(word)) || /\b(uh[- ]huh|mm[- ]?hmm)\b/i.test(reply) ? 'confirmed' : 'unanswered';
}

const SIGN_NAMES: Readonly<Record<string, string>> = { '.': 'dot', '_': 'underscore', '-': 'dash', '+': 'plus' };

/** The address as it is said back: the part before the "at" one character at a time, the rest in words. `s k y 4 1 1 at gmail dot com`. */
export function spokenEmail(email: string): string {
  const at = email.lastIndexOf('@');
  const local = [...email.slice(0, at)].map((char) => SIGN_NAMES[char] ?? char).join(' ');
  const domain = email.slice(at + 1).split('.').join(' dot ');
  return `${local} at ${domain}`;
}

import type { ToolCallTurn } from '../retell';

/*
 * 7 Dec, staging (call_db04abff870aaf8fe78e1522313): asked "May I have your full name, please?",
 * the caller said "Yeah." and never gave a name. The agent booked under "sky test", the first
 * part of the email address the caller spelled later, and the invitation carried that name.
 *
 * The rules ask the agent for the caller's own words; this checks the name is among them. A
 * name is used only when the caller said some part of it on this call, outside the reply that
 * dictated an email address.
 */

export type NameVerdict = 'said' | 'not_said' | 'cannot_tell';

/** A reply that dictates an email address: its letters are an address, never a name. */
const EMAIL_REPLY = /@|\b(at|arobase|arroba)\b.*\b(dot|point|punto|com|net|org|ca)\b/i;
const LATIN = /[a-z]/i;
/** Words a caller says that are never their name: "Yeah." to the name question, "new client", a placeholder the model fills in. */
const NOT_A_NAME = new Set([
  'yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'no', 'nope', 'hi', 'hello', 'please', 'thanks', 'thank', 'you', 'the', 'and', 'its', 'it', 'is', 'my', 'name',
  'unknown', 'caller', 'customer', 'client', 'guest', 'patient', 'new', 'existing', 'none', 'anonymous', 'mr', 'mrs', 'ms', 'not', 'given', 'provided',
  'oui', 'non', 'merci', 'bonjour', 'inconnu', 'si', 'gracias', 'hola',
]);

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const words = (text: string): string[] => fold(text).match(/\p{L}+/gu) ?? [];

/** The caller's words outside an email reply, plus each run of single letters joined: "m a y a" is also `maya`. */
function callerWords(turns: readonly ToolCallTurn[]): Set<string> {
  const said = new Set<string>();
  for (const turn of turns) {
    if (turn.role !== 'user' || EMAIL_REPLY.test(turn.content)) continue;
    let spelled = '';
    for (const word of [...words(turn.content), '']) {
      if (word.length === 1) {
        spelled += word;
        continue;
      }
      if (spelled.length > 1) said.add(spelled);
      spelled = '';
      if (word) said.add(word);
    }
  }
  return said;
}

/**
 * Whether the caller said this name. One part of it is enough: a transcript spells a surname
 * two ways in one call. `cannot_tell` when the name and the caller's words are not in one
 * script (an Arabic call, a name passed in Latin letters), which is no reason to refuse.
 */
export function nameVerdict(turns: readonly ToolCallTurn[], name: string): NameVerdict {
  const all = words(name).filter((part) => part.length > 1);
  if (all.length === 0) return 'cannot_tell';
  const parts = all.filter((part) => !NOT_A_NAME.has(part));
  // "Yeah", "Unknown caller": a name made only of such words is not one the caller gave.
  if (parts.length === 0) return 'not_said';
  const said = callerWords(turns);
  const latinName = parts.some((part) => LATIN.test(part));
  const sameScript = [...said].some((word) => LATIN.test(word) === latinName);
  if (!sameScript) return 'cannot_tell';
  return parts.some((part) => said.has(part)) ? 'said' : 'not_said';
}

/** The name as it is compared between two requests of one call. */
export function sameName(a: unknown, b: string): boolean {
  return typeof a === 'string' && words(a).join(' ') === words(b).join(' ');
}

import { isPhoneFieldName, type CapturedPhoneCheck, type CapturedPhoneStatus } from '@portal/schemas';
import { isSupportedCountry, parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';

/**
 * Captured phone numbers, checked against what the caller actually said (§9.8).
 *
 * The voice agent and the post-call analysis are both language models, and on 26 Oct a
 * caller who said nine digits twice ("eight seven six five four three two one zero")
 * heard ten read back, and ten were captured: `8765432100`. Ten digits is a perfectly
 * valid number in India and in North America, so a format check alone passes the very
 * number that was invented. What catches it is the transcript: a captured number whose
 * digits the caller never said, in that order, was made up somewhere after the caller
 * spoke. The prompt rule (`FIXED_PLATFORM_GUARDRAILS`) is what stops the agent doing it;
 * this is what tells staff when it happened anyway.
 *
 * Nothing here rewrites what the platform stored. It is a read-time verdict, so an older
 * call is checked the same way the next one is, and nothing ever "repairs" a number.
 */

export interface CapturedPhoneInput {
  /** `analysis_json.custom_analysis_data`. */
  captured: unknown;
  /** The caller's own turns, in order (`callerUtterances`). Empty when there is no transcript. */
  callerTurns: readonly string[];
  /** The caller id, when the platform had one: "call me back on this number" is a fine answer. */
  callerId?: string | null;
  /** ISO 3166 regions a number is valid in: the workspace's country, the agent's locales. */
  regions: readonly string[];
}

export function checkCapturedPhones(input: CapturedPhoneInput): CapturedPhoneCheck[] {
  if (!input.captured || typeof input.captured !== 'object' || Array.isArray(input.captured)) return [];
  const regions = supportedRegions(input.regions);
  const spoken = dictatedRuns(input.callerTurns);
  const runs = spoken.map((r) => r.digits);
  const windows = joinedWindows(runs);
  const heard = phoneLengthRuns(runs);
  const callerForms = input.callerId ? nationalForms(input.callerId, regions) : [];

  const checks: CapturedPhoneCheck[] = [];
  for (const [field, raw] of Object.entries(input.captured as Record<string, unknown>)) {
    if (!isPhoneFieldName(field)) continue;
    const value = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : '';
    // An Arabic agent's analysis writes «٠٥٥١٢٣٤٥٦٧» (ADR 0027): the checks below read
    // ASCII digits, the response keeps what was captured.
    const ascii = asciiDigits(value);
    const digits = ascii.replace(/\D/g, '');
    if (!digits) continue;

    const forms = nationalForms(ascii, regions);
    const said = windows.some((w) => forms.some((f) => w.includes(f))) || forms.some((f) => saidWithCorrection(f, spoken));
    const isCallerId = callerForms.some((c) => forms.includes(c));
    let status: CapturedPhoneStatus = 'ok';
    if (input.callerTurns.length > 0 && !said && !isCallerId) status = 'mismatch';
    else if (!isValidIn(ascii, regions)) status = 'invalid';

    checks.push({ field, value, status, digits: digits.length, heard: status === 'ok' ? [] : heard });
  }
  return checks;
}

/**
 * The caller's turns from what `call_analyzed` stored: `transcript_object` (`{role,
 * content}` per utterance), else the plain text's `User:` lines.
 */
export function callerUtterances(json: unknown, text: string | null | undefined): string[] {
  if (Array.isArray(json)) {
    const turns = json
      .map((u) => (u && typeof u === 'object' ? (u as { role?: unknown; content?: unknown }) : null))
      .filter((u): u is { role: string; content: string } => u?.role === 'user' && typeof u.content === 'string')
      .map((u) => u.content.trim())
      .filter(Boolean);
    if (turns.length) return turns;
  }
  if (!text?.trim()) return [];
  const turns: string[] = [];
  let inCaller = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(agent|user|assistant|caller|customer)\s*:\s*(.*)$/i.exec(line);
    if (m) {
      const who = m[1]!.toLowerCase();
      inCaller = who === 'user' || who === 'caller' || who === 'customer';
      if (inCaller) turns.push(m[2] ?? '');
    } else if (inCaller && turns.length) {
      turns[turns.length - 1] = `${turns[turns.length - 1]} ${line}`;
    }
  }
  return turns.map((t) => t.trim()).filter(Boolean);
}

const UNITS: Record<string, string> = {
  zero: '0', nought: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const TEENS: Record<string, string> = {
  ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19',
};
const TENS: Record<string, string> = { twenty: '2', thirty: '3', forty: '4', fifty: '5', sixty: '6', seventy: '7', eighty: '8', ninety: '9' };
/**
 * Arabic digit words (ADR 0027), after `normaliseArabic`: «اثنين» and «اثنان», «ثلاثة»
 * and «ثلاث», the Gulf «ثنين» and «تسعه». Teens and tens are not here — numbers are
 * dictated digit by digit, which is what the agent asks for.
 */
const ARABIC_UNITS: Record<string, string> = {
  صفر: '0', واحد: '1', اثنين: '2', اثنان: '2', ثنين: '2', ثلاثه: '3', ثلاث: '3', تلاته: '3', اربعه: '4', اربع: '4',
  خمسه: '5', خمس: '5', سته: '6', ست: '6', سبعه: '7', سبع: '7', ثمانيه: '8', ثماني: '8', ثمان: '8', تمانيه: '8',
  تسعه: '9', تسع: '9',
};
for (const [word, digit] of Object.entries(ARABIC_UNITS)) UNITS[word] = digit;

/** Eastern Arabic and Persian numerals → ASCII. */
export function asciiDigits(text: string): string {
  return text.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (d) => String((d.charCodeAt(0) - 0x0660) % 0x90));
}

/**
 * One spelling per Arabic word: no diacritics or tatweel, every alef plain, tā' marbūṭa
 * as hā', alif maqṣūra as yā'. «وخمسة» ("and five") loses its «و» in `spokenDigitRuns`.
 */
function normaliseArabic(text: string): string {
  return text
    .replace(/[\u064b-\u0652\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

/** Said in the middle of a number without ending it. */
const FILLERS = new Set(['uh', 'um', 'umm', 'er', 'erm', 'ah', 'hmm', 'mm']);
const REPEATS: Record<string, number> = { double: 2, triple: 3 };

/**
 * The digit runs in one utterance, as a person dictates them: numerals, digit words,
 * "oh" for zero inside a number, "double five", "eighteen", "twenty one", "twenty-one
 * hundred". Punctuation never ends a run (a transcript writes "Eight seven, six. Five"),
 * any other word does. Nothing is inferred: a run holds exactly the digits said.
 */
export function spokenDigitRuns(utterance: string): string[] {
  return digitRuns(utterance).map((r) => r.digits);
}

interface DigitRun {
  digits: string;
  /** Said right after "not": the group the caller is rejecting ("four one six, not nine six"). */
  rejected: boolean;
  /** The whole utterance was this one run: digits and fillers, no other word. */
  alone?: boolean;
  /** The utterance names an end of the number or rejects a digit ("the last digit is three, not four"). */
  fix?: Fix;
}

interface Fix {
  /** "last" / "first": which end of the number the caller named, when they did. */
  end: 'first' | 'last' | null;
  /** The single digit said right after "not" in that utterance, when there is one. */
  not: string | null;
}


/** A run this long is a number already; a digits-only turn after it starts a new run. */
const DICTATION_JOIN_BELOW = 7;

/**
 * Every caller turn's runs, with a number dictated one piece per turn put back together:
 * "four", "six", "one", "five", "five", "zero one two three" arrived as six turns because
 * the agent kept cutting in (30 Nov), and `joinedWindows` joins three runs at most. Only
 * turns that are nothing but digits are joined, so "a table for 4" never extends a number.
 */
function dictatedRuns(turns: readonly string[]): DigitRun[] {
  const out: DigitRun[] = [];
  for (const turn of turns) {
    const runs = digitRuns(turn);
    const last = out[out.length - 1];
    if (runs.length === 1 && runs[0]!.alone && last?.alone && last.digits.length < DICTATION_JOIN_BELOW) last.digits += runs[0]!.digits;
    else out.push(...runs);
  }
  return out;
}

function digitRuns(utterance: string): DigitRun[] {
  const tokens = (normaliseArabic(asciiDigits(utterance)).toLowerCase().match(/[a-z]+|[\u0621-\u064a]+|\d+/g) ?? []).map((token) =>
    // «وخمسة»: a digit word with "and" glued to it.
    token.length > 2 && token.startsWith('و') && token.slice(1) in ARABIC_UNITS ? token.slice(1) : token,
  );
  const runs: DigitRun[] = [];
  let run = '';
  let rejected = false;
  let otherWords = false;
  const end = (token?: string) => {
    if (run) runs.push({ digits: run, rejected });
    run = '';
    rejected = token === 'not';
    if (token !== undefined) otherWords = true;
  };
  const digitOf = (token: string | undefined): string | null =>
    token === undefined ? null : /^\d$/.test(token) ? token : (UNITS[token] ?? null);

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (/^\d+$/.test(token)) run += token;
    else if (token in UNITS) run += UNITS[token];
    else if ((token === 'oh' || token === 'o') && (run || digitOf(tokens[i + 1]) !== null)) run += '0';
    else if (token in TEENS) run += TEENS[token];
    else if (token in TENS) {
      const unit = UNITS[tokens[i + 1] ?? ''];
      if (unit && unit !== '0') {
        run += TENS[token] + unit;
        i++;
      } else run += `${TENS[token]}0`;
    } else if (token in REPEATS && digitOf(tokens[i + 1]) !== null) {
      run += digitOf(tokens[i + 1])!.repeat(REPEATS[token]!);
      i++;
    } else if (token === 'hundred' && run) run += '00';
    else if (token === 'thousand' && run) run += '000';
    else if (FILLERS.has(token)) continue;
    else end(token);
  }
  end();
  if (runs.length === 1 && !otherWords) runs[0]!.alone = true;
  const words = tokens.join(' ');
  const fix: Fix = {
    end: /\b(last|final)\b/.test(words) ? 'last' : /\bfirst\b/.test(words) ? 'first' : null,
    not: runs.find((r) => r.rejected && r.digits.length === 1)?.digits ?? null,
  };
  // Only a turn that names an end of the number or rejects a digit is a correction.
  if (fix.end || fix.not) for (const r of runs) r.fix = fix;
  return runs;
}

/**
 * Every run, and every run joined to the next one or two: a caller who says "nine eight
 * seven, sorry, six five four…" or splits the number over two turns still said it.
 * Kept short so that unrelated numbers in a call ("Friday at 7, party of 4") are not
 * strung together into one the caller never said.
 */
function joinedWindows(runs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < runs.length; i++) {
    let joined = '';
    for (let j = i; j < Math.min(runs.length, i + 3); j++) {
      joined += runs[j];
      out.push(joined);
    }
  }
  return out;
}

/** A group said to fix part of a number: longer than a stray digit, shorter than a number. */
const CORRECTION_MIN = 2;
const CORRECTION_MAX = 5;
/** Digits of the number that must come from the first dictation, not from the correction. */
const CORRECTION_KEPT_MIN = 6;
/** Leading digits of a dictation that may be a country code the captured number leaves out. */
const COUNTRY_CODE_MAX = 3;

/**
 * The caller fixed part of the number in a later group: "four y six five five five zero
 * one two three", then "four one six, not nine six" (30 Nov). The number is the earlier
 * dictation with that one group laid over a stretch of its own length, give or take a
 * digit the transcript lost or doubled. Every digit is still one the caller said.
 *
 * One digit counts only in a turn worded as a correction ("the last digit is three, not
 * four", 1 Dec): it replaces exactly one digit, at the end the caller named, and the
 * digit it replaces is the one they rejected. A stray "3" elsewhere vouches for nothing.
 */
function saidWithCorrection(number: string, spoken: readonly DigitRun[]): boolean {
  const runs = spoken.map((r) => r.digits);
  for (let g = 1; g < runs.length; g++) {
    const group = runs[g]!;
    const fix = group.length === 1 ? spoken[g]!.fix : undefined;
    if (spoken[g]!.rejected || group.length > CORRECTION_MAX) continue;
    if (group.length < CORRECTION_MIN && !fix) continue;
    const earlier = joinedWindows(runs.slice(0, g)).flatMap(withoutCountryCode);
    for (let at = number.indexOf(group); at >= 0; at = number.indexOf(group, at + 1)) {
      const head = number.slice(0, at);
      const tail = number.slice(at + group.length);
      if (head.length + tail.length < CORRECTION_KEPT_MIN) continue;
      if (fix && ((fix.end === 'last' && tail) || (fix.end === 'first' && head))) continue;
      const fits = earlier.some((w) => {
        if (!w.startsWith(head) || !w.endsWith(tail)) return false;
        const replaced = w.length - head.length - tail.length;
        if (!fix) return Math.abs(replaced - group.length) <= 1;
        return replaced === 1 && (fix.not === null || w[head.length] === fix.not);
      });
      if (fits) return true;
    }
  }
  return false;
}

/** A dictation as said, and without up to three leading digits ("plus one, four one six…"). */
function withoutCountryCode(window: string): string[] {
  const out = [window];
  for (let k = 1; k <= COUNTRY_CODE_MAX && window.length - k >= CORRECTION_KEPT_MIN + 1; k++) out.push(window.slice(k));
  return out;
}

/** Runs long enough to be a phone number, latest last, at most three. */
function phoneLengthRuns(runs: readonly string[]): string[] {
  const seen = [...new Set(runs.filter((r) => r.length >= 6))];
  return seen.slice(-3);
}

/**
 * The digit strings a caller could have said for this number: as written, and its
 * national number in each region (no country code, no trunk 0) — a caller in India says
 * "98765 43210", the analysis may write "+91 98765 43210". Short forms are not returned,
 * so a stray "2" in the transcript never vouches for a number.
 */
function nationalForms(value: string, regions: readonly CountryCode[]): string[] {
  const forms = new Set<string>();
  const digits = value.replace(/\D/g, '');
  forms.add(digits);
  if (digits.startsWith('0')) forms.add(digits.replace(/^0+/, ''));
  for (const parsed of parsedIn(value, regions)) forms.add(String(parsed.nationalNumber));
  return [...forms].filter((f) => f.length >= 6);
}

function isValidIn(value: string, regions: readonly CountryCode[]): boolean {
  return parsedIn(value, regions).some((p) => p.isValid());
}

function parsedIn(value: string, regions: readonly CountryCode[]) {
  const trimmed = value.trim();
  const digits = trimmed.replace(/\D/g, '');
  const candidates = [
    ...regions.map((r) => parsePhoneNumberFromString(trimmed, r)),
    trimmed.startsWith('+') || trimmed.startsWith('00') ? parsePhoneNumberFromString(`+${digits.replace(/^00/, '')}`) : undefined,
    // "919876543210" — a country code said without the plus. Only for a number too long
    // to be national, so nine digits never turn into some other country's number.
    !trimmed.startsWith('+') && digits.length >= 11 ? parsePhoneNumberFromString(`+${digits}`) : undefined,
  ];
  return candidates.filter((p): p is NonNullable<typeof p> => Boolean(p));
}

function supportedRegions(regions: readonly string[]): CountryCode[] {
  const out = new Set<CountryCode>();
  for (const r of regions) {
    const code = r.trim().toUpperCase();
    if (isSupportedCountry(code)) out.add(code);
  }
  return [...out];
}

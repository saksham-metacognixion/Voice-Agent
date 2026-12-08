import { describe, expect, it } from 'vitest';
import type { ToolCallMade, ToolCallTurn } from '../retell';
import { timeForms, timeVerdict } from './agreed-time';

const agent = (content: string): ToolCallTurn => ({ role: 'agent', content });
const user = (content: string): ToolCallTurn => ({ role: 'user', content });
const check = (date: string, times: string[] | null, args: Record<string, unknown> = { date }): ToolCallMade => ({ name: 'check_availability', args, result: times ? { status: 'ok', date, times } : null });

const FRIDAY = '2027-01-01';

describe('timeVerdict', () => {
  // call_142ac40d454877b61404319c70e, the caller's words; the agent's are shortened.
  const QA_CALL = [
    agent('Hi, this is Priya from Oraly. How can I help you today?'),
    user('I want to buy you your voice agent for my business.'),
    user('My budget is approved, and I want to start next month.'),
    agent('Who will be the decision-maker for this purchase?'),
    user('Yes. I designed.'),
    agent('May I have your full name, please?'),
    user('Maya Thomas.'),
    agent('May I have your phone number, please?'),
    user("It's four one six five five five zero one two two."),
    agent('Your phone number is 4 1 6 5 5 5 0 1 2 2, is that right?'),
    user('Yes.'),
    agent('What email address should I send the invitation to? Please spell it out for me.'),
    user('s k y t e s t four one one at Gmail dot com.'),
    agent('The email address is s k y t e s t four one one at Gmail dot com, is that right?'),
    user('Yes.'),
  ];

  it('refuses a booking with no availability check before it: 8 Dec, 1 January at 9 AM for a caller who asked for nothing', () => {
    expect(timeVerdict([], QA_CALL, FRIDAY, '09:00', 'en-US')).toBe('not_checked');
    // A check for another date is no check for this one.
    expect(timeVerdict([check('2026-12-10', ['09:00'])], QA_CALL, FRIDAY, '09:00', 'en-US')).toBe('not_checked');
  });

  it('refuses a time the check did not return', () => {
    expect(timeVerdict([check(FRIDAY, ['09:30', '10:00'])], [agent('9:30 AM or 10 AM?'), user('Ten.')], FRIDAY, '09:00', 'en-US')).toBe('not_offered');
    // A later check that returned it is enough.
    expect(timeVerdict([check(FRIDAY, ['09:30']), check(FRIDAY, ['09:00'])], [agent('9 AM is free. Shall I book it?'), user('Yes.')], FRIDAY, '09:00', 'en-US')).toBe('agreed');
  });

  it('refuses a returned time nobody said to the caller: the agent checked on its own and went on to the details', () => {
    expect(timeVerdict([check(FRIDAY, ['09:00', '09:30'])], QA_CALL, FRIDAY, '09:00', 'en-US')).toBe('not_agreed');
  });

  it('refuses when the caller turned the offer down, and when the agent said the time with nothing answered yet', () => {
    const offered = [check(FRIDAY, ['09:00'])];
    expect(timeVerdict(offered, [agent('Friday, January 1 at 9 AM is free. Would you like it?'), user('No, thank you.')], FRIDAY, '09:00', 'en-US')).toBe('not_agreed');
    expect(timeVerdict(offered, [agent('Friday, January 1 at 9 AM is free. Would you like it?')], FRIDAY, '09:00', 'en-US')).toBe('not_agreed');
  });

  it('lets through a time the agent offered and the caller answered, however the caller put it', () => {
    const offered = [check(FRIDAY, ['09:00', '09:30', '14:00'])];
    const offer = agent('On Friday, January 1 I have 9 AM, 9:30 AM or 2 PM. Which suits?');
    for (const [reply, time] of [['Yes, the first one.', '09:00'], ['The second one.', '09:30'], ['Two works.', '14:00'], ['Maya Thomas.', '09:00']] as const) {
      expect(timeVerdict(offered, [offer, user(reply)], FRIDAY, time, 'en-US')).toBe('agreed');
    }
  });

  it('lets through a time the caller said themselves, in the ways a transcript writes it', () => {
    const offered = [check(FRIDAY, ['14:00', '14:30', '12:00'])];
    for (const said of ['Can I come at 2 PM?', 'Two p.m. please.', "Two o'clock.", 'at 14:00']) expect(timeVerdict(offered, [user(said)], FRIDAY, '14:00', 'en-US')).toBe('agreed');
    for (const said of ['2:30 PM.', 'Two thirty.', 'No, 2:30 instead.']) expect(timeVerdict(offered, [agent('2 PM?'), user(said)], FRIDAY, '14:30', 'en-US')).toBe('agreed');
    expect(timeVerdict(offered, [user('Noon is good.')], FRIDAY, '12:00', 'en-US')).toBe('agreed');
  });

  it('does not find a time inside another one or inside a phone number', () => {
    const offered = [check(FRIDAY, ['09:00', '14:00'])];
    expect(timeVerdict(offered, [agent('I have 9:30 AM.'), user('Okay.')], FRIDAY, '09:00', 'en-US')).toBe('not_agreed');
    expect(timeVerdict(offered, [agent('Your number ends 5 5 1 9, am I right?'), user('Yes.')], FRIDAY, '09:00', 'en-US')).toBe('not_agreed');
    expect(timeVerdict(offered, [agent('12 PM?'), user('Yes.')], FRIDAY, '14:00', 'en-US')).toBe('not_agreed');
  });

  it('reads a French call, and refuses nothing in a language whose times it cannot read', () => {
    const offered = [check(FRIDAY, ['14:00', '14:30'])];
    expect(timeVerdict(offered, [agent('Vendredi 1 janvier, j’ai 14 h ou 14 h 30. Lequel vous convient?'), user('Le premier.')], FRIDAY, '14:00', 'fr-CA')).toBe('agreed');
    expect(timeVerdict(offered, [agent('J’ai 14 h 30.'), user('Oui.')], FRIDAY, '14:00', 'fr-CA')).toBe('not_agreed');
    expect(timeVerdict(offered, [agent('لدي موعد.'), user('نعم')], FRIDAY, '14:00', 'ar-SA')).toBe('agreed');
    // The check still has to have been made.
    expect(timeVerdict([], [user('نعم')], FRIDAY, '14:00', 'ar-SA')).toBe('not_checked');
  });

  it('refuses nothing for an answer the transcript does not hold: the check was made, what it returned is unknown', () => {
    expect(timeVerdict([check(FRIDAY, null)], [agent('9 AM is free.'), user('Great.')], FRIDAY, '09:00', 'en-US')).toBe('agreed');
    // The date is read from the arguments then.
    expect(timeVerdict([check(FRIDAY, null, { date: '2026-12-10' })], [user('9 AM.')], FRIDAY, '09:00', 'en-US')).toBe('not_checked');
  });
});

describe('timeForms', () => {
  it('writes the hour as digits and as a word, and half hours both ways', () => {
    expect(timeForms(9 * 60, 'en-US')).toEqual(expect.arrayContaining(['9am', 'nineam', '9oclock', '9:00']));
    expect(timeForms(14 * 60 + 30)).toEqual(expect.arrayContaining(['230pm', '2:30', '14:30', 'twothirty']));
    expect(timeForms(14 * 60, 'fr-CA')).toEqual(expect.arrayContaining(['14h', '14heures']));
    expect(timeForms(9 * 60, 'es-ES')).toBeNull();
  });
});

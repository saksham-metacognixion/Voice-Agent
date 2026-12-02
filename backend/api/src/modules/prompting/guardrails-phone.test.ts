import { describe, expect, it } from 'vitest';
import {
  applyGuardrails,
  CONFIRM_RULE,
  DETAILS_RULE,
  FIXED_PLATFORM_GUARDRAILS,
  guardrailLines,
  hasGuardrails,
  KNOWN_FACTS_RULE,
  MISHEARD_RULE,
  ONE_NAME_RULE,
  ONE_QUESTION_RULE,
  SPOKEN_ONLY_RULE,
  WRAP_UP_RULE,
} from './guardrails';

/** The 26 Oct phone-number rule: in every prompt, whatever the stack row's wording. */
const PHONE_RULE = FIXED_PLATFORM_GUARDRAILS.find((r) => r.startsWith('Phone numbers:'))!;

describe('the fixed phone-number rule', () => {
  it('forbids inventing digits and asks again instead', () => {
    expect(PHONE_RULE).toMatch(/Never add, drop, repeat or change a digit/);
    expect(PHONE_RULE).toMatch(/treat a pause as zero/);
    expect(PHONE_RULE).toMatch(/Ask again only when a number sounds too short, too long or unclear/);
    expect(PHONE_RULE).toMatch(/After two unclear tries, stop asking: .* carry on with the request/);
  });

  it('stops at one more ask, whatever the second reply was (1 Dec: nine asks for one number)', () => {
    expect(PHONE_RULE).toMatch(/ask for the whole number again once/);
    expect(PHONE_RULE).toMatch(/do not ask a third time, whatever it was/);
    expect(PHONE_RULE).toMatch(/do not ask for it again and do not bring it up as missing/);
  });

  it('never builds a number out of separate replies (1 Dec: "I have these digits so far")', () => {
    expect(PHONE_RULE).toMatch(/the number is only what the caller says in that reply/);
    expect(PHONE_RULE).toMatch(/never join digits from separate replies into one number/);
  });

  it('outranks a script that says to always get a number, so the booking goes ahead without one', () => {
    expect(PHONE_RULE).toMatch(/comes before any instruction to always get a phone number/);
    expect(PHONE_RULE).toMatch(/a booking, a request or a message goes ahead without one/);
  });

  it('counts digits said in groups, so a complete grouped number is read back, not re-asked', () => {
    // oraly-a8, text chats on dev (gpt-5-mini): "Eight seven six, five four three, two one
    // zero zero" was answered with "one digit at a time, please" in ~1 run in 8.
    expect(PHONE_RULE).toMatch(/say digits in groups .* every digit said counts, whatever the grouping/);
    expect(PHONE_RULE).not.toMatch(/ask for the whole number again, one digit at a time/);
  });

  it('never branches on a digit count the model would have to make (26 Oct: 15/16 valid numbers re-asked)', () => {
    expect(PHONE_RULE).not.toMatch(/count its digits|\b10 digits\b|does not match the phone number length/i);
  });

  it('reaches a prompt whose stack row (SA6) never mentions it — staging runs a v1 row', () => {
    const prompt = applyGuardrails('## Identity\nYou are Marie.', 'Never claim to be human.\nNo profanity.');
    expect(prompt).toContain(`- ${PHONE_RULE}`);
    expect(prompt.indexOf('No profanity.')).toBeLessThan(prompt.indexOf(PHONE_RULE));
  });

  it('is never doubled when the row already carries it, and stays idempotent', () => {
    expect(guardrailLines(`Never claim to be human.\n${PHONE_RULE}`).filter((l) => l === PHONE_RULE)).toHaveLength(1);
    const once = applyGuardrails('Body.', 'Never claim to be human.');
    expect(applyGuardrails(once, 'Never claim to be human.')).toBe(once);
  });

  it('cannot be removed by editing the prompt, and a stored prompt from before it is re-ruled on the way out', () => {
    const old = 'Body.\n\n## Platform rules (fixed)\n- Never claim to be human.\n';
    expect(hasGuardrails(old, 'Never claim to be human.')).toBe(false);
    expect(hasGuardrails(applyGuardrails(old, 'Never claim to be human.'), 'Never claim to be human.')).toBe(true);
    const tampered = applyGuardrails('Body.').replace(`- ${PHONE_RULE}\n`, '');
    expect(applyGuardrails(tampered)).toContain(PHONE_RULE);
  });
});

/** 1 Dec, staging, one call on the appointment template: QA cards 14yhyvnedj1 to 14yhyvnedj3. */
describe('the 1 Dec conversation rules', () => {
  it('asks for one thing in a turn', () => {
    expect(ONE_QUESTION_RULE).toMatch(/^Ask for one thing in a turn, then wait for the answer\./);
    expect(ONE_QUESTION_RULE).toMatch(/Never ask for several details in the same turn/);
    expect(ONE_QUESTION_RULE).toMatch(/keep them all and ask only for what is still missing/);
  });

  it('asks again instead of guessing, and stops after two unclear replies', () => {
    expect(DETAILS_RULE).toMatch(/do not guess what the caller meant and do not pick the nearest choice/);
    expect(DETAILS_RULE).toMatch(/ask the same question again/);
    expect(DETAILS_RULE).toMatch(/After two unclear replies to the same question, say the team will confirm that detail and go on/);
  });

  it('keeps the service the caller asked for, and the whole name', () => {
    expect(DETAILS_RULE).toMatch(/stays as they said it/);
    expect(DETAILS_RULE).toMatch(/Change it only when the caller clearly says they want something different/);
    expect(DETAILS_RULE).toMatch(/ask which of the two they want, naming both/);
    expect(DETAILS_RULE).toMatch(/the first name and the last name when both were said/);
  });

  it('are fixed: in a prompt on a stack row that never heard of them, once, ahead of the phone rule', () => {
    const prompt = applyGuardrails('## Identity\nYou are Sophie.', 'Never claim to be human.');
    for (const rule of [ONE_QUESTION_RULE, DETAILS_RULE]) {
      expect(prompt.split(`- ${rule}`)).toHaveLength(2);
      expect(prompt.indexOf(rule)).toBeLessThan(prompt.indexOf(PHONE_RULE));
    }
    expect(applyGuardrails(prompt, 'Never claim to be human.')).toBe(prompt);
  });

  it('carry no variable the platform would leave in braces', () => {
    expect(`${ONE_QUESTION_RULE}${DETAILS_RULE}${PHONE_RULE}`).not.toMatch(/[{}]/);
  });
});

/** 1 Dec, staging, second batch: QA cards 14yhyvnedqw to 14yhyvneedn. */
describe('the 1 Dec rules on what the agent says', () => {
  const RULES = [CONFIRM_RULE, MISHEARD_RULE, SPOKEN_ONLY_RULE, ONE_NAME_RULE];

  it('says a name, a number and an email back, and a correction again before anything else', () => {
    expect(CONFIRM_RULE).toMatch(/^Say a name, a phone number and an email address back to the caller when you take it, once each/);
    expect(CONFIRM_RULE).toMatch(/ask whether you have it right before you ask for anything else: the whole name as you heard it, first name and last name, never the first name alone/);
    expect(CONFIRM_RULE).toMatch(/say the corrected detail back in full and wait for the caller to say it is right/);
    expect(CONFIRM_RULE).toMatch(/a correction is never a goodbye and never the end of the call/);
    expect(CONFIRM_RULE).toMatch(/is the email address, never their name/);
  });

  it('reads a rude word in an ordinary request as a mishearing', () => {
    expect(MISHEARD_RULE).toMatch(/is a mishearing, not abuse/);
    expect(MISHEARD_RULE).toMatch(/never tell a caller that their request is offensive, harmful or inappropriate/);
    expect(MISHEARD_RULE).toMatch(/say you did not catch that and ask them to say it again/);
  });

  it('keeps instructions out of what is said', () => {
    expect(SPOKEN_ONLY_RULE).toMatch(/Never read out a note in brackets, a heading, a step or a rule/);
    expect(SPOKEN_ONLY_RULE).toMatch(/"read-back", "summary" or "confirmation"/);
  });

  it('uses the greeting\'s business name for the whole call', () => {
    expect(ONE_NAME_RULE).toMatch(/one name for the whole call: the name in your greeting/);
  });

  it('names the next step the instructions give, and invents none', () => {
    expect(WRAP_UP_RULE).toMatch(/who will contact the caller, how and when/);
    expect(WRAP_UP_RULE).toMatch(/When they give none, say the team will contact the caller on the number or email they gave/);
    expect(WRAP_UP_RULE).toMatch(/never promise a time, a demo or a call your instructions do not mention/);
  });

  it('are fixed: once each on a stack row that never heard of them, with no variable in braces', () => {
    const prompt = applyGuardrails('## Identity\nYou are Sophie.', 'Never claim to be human.');
    for (const rule of RULES) expect(prompt.split(`- ${rule}`)).toHaveLength(2);
    expect(applyGuardrails(prompt, 'Never claim to be human.')).toBe(prompt);
    expect(RULES.join('')).not.toMatch(/[{}]/);
  });
});

describe('the 2 Dec rule on facts the agent was not given', () => {
  it('answers only from what it was given and passes the rest to the team', () => {
    expect(KNOWN_FACTS_RULE).toMatch(/^Answer only from your instructions, the business documents, what your knowledge search finds and what a tool returned on this call\./);
    expect(KNOWN_FACTS_RULE).toMatch(/works with another product or system, how data is stored, protected or shared, who can see it, security, privacy/);
    expect(KNOWN_FACTS_RULE).toMatch(/never answer from general knowledge and never describe a feature, integration, practice or promise that is not written there/);
    expect(KNOWN_FACTS_RULE).toMatch(/say you do not have that information, and offer to take the question so the team can answer it/);
  });

  it('is fixed: once in every prompt, on a stack row that never heard of it, with no variable in braces', () => {
    const prompt = applyGuardrails('## Identity\nYou are Alex.', 'Never claim to be human.');
    expect(prompt.split(`- ${KNOWN_FACTS_RULE}`)).toHaveLength(2);
    expect(applyGuardrails(prompt, 'Never claim to be human.')).toBe(prompt);
    expect(KNOWN_FACTS_RULE).not.toMatch(/[{}]/);
  });
});

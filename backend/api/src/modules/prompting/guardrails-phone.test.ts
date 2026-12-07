import { describe, expect, it } from 'vitest';
import {
  ALREADY_GIVEN_RULE,
  applyGuardrails,
  CLOSING_RULE,
  CONFIRM_RULE,
  DETAILS_RULE,
  FIXED_PLATFORM_GUARDRAILS,
  guardrailLines,
  hasGuardrails,
  KEPT_DETAILS_RULE,
  KNOWN_FACTS_RULE,
  MISHEARD_RULE,
  ONE_NAME_RULE,
  ONE_QUESTION_RULE,
  SHORT_ANSWER_RULE,
  SIDE_QUESTION_RULE,
  SPOKEN_ONLY_RULE,
  TRANSFER_RULE,
  WRAP_UP_RULE,
} from './guardrails';

/** The 26 Oct phone-number rule: in every prompt, whatever the stack row's wording. */
const PHONE_RULE = FIXED_PLATFORM_GUARDRAILS.find((r) => r.startsWith('Phone numbers:'))!;
const PHONE_REPEAT_RULE = FIXED_PLATFORM_GUARDRAILS.find((r) => r.startsWith('When a reply to a phone-number question'))!;

describe('the fixed phone-number rule', () => {
  it('forbids inventing digits', () => {
    expect(PHONE_RULE).toMatch(/Never add, drop, repeat or change a digit/);
    expect(PHONE_RULE).toMatch(/treat a pause as zero/);
    expect(PHONE_RULE).toMatch(/A word or a few digits \("five", "one two", "it's four, then five"\) is not a clear, whole number, and is never the start or the rest of one/);
  });

  /*
   * 1 to 3 Dec: three wordings of a count ("after two unclear tries", "twice in the whole
   * call", "one number at most twice") each came back from staging with four asks. The rule
   * that passed bench:incall has no count: the step depends on the agent's
   * own last message.
   */
  it('gives one repeat, decided from the agent\'s own last message, never from a count', () => {
    expect(PHONE_REPEAT_RULE).toMatch(/what you do depends only on your own last message/);
    expect(PHONE_REPEAT_RULE).toMatch(/If your last message was your first request for the number, say exactly: "Sorry, I didn't catch the whole number\. Could you say it once more\?"/);
    expect(PHONE_REPEAT_RULE).toMatch(/If your last message was that sentence, the caller has had their repeat, even when they sound as if they are still going/);
    expect(PHONE_REPEAT_RULE).toMatch(/do not say the sentence again and do not ask in any other words/);
    expect(`${PHONE_RULE} ${PHONE_REPEAT_RULE}`).not.toMatch(/at most twice|two unclear tries|a third time|second ask/i);
  });

  it('closes the number in one sentence and carries on, and keeps it closed', () => {
    expect(PHONE_REPEAT_RULE).toMatch(/The closing sentence is "No problem, the team will confirm your number\."/);
    expect(PHONE_REPEAT_RULE).toMatch(/go on with the next step of the request in the same turn/);
    expect(PHONE_REPEAT_RULE).toMatch(/From then on the number is closed for the rest of the call/);
    expect(PHONE_REPEAT_RULE).toMatch(/do not ask for the number, do not repeat the digits and do not join them to earlier ones/);
    expect(PHONE_REPEAT_RULE).toMatch(/Only a whole number said in one reply reopens it: read it back once/);
  });

  it('gives a changed number the same one repeat and the same closing sentence (3 Dec: four asks for a changed number)', () => {
    expect(PHONE_REPEAT_RULE).toMatch(/first ask "Sure, what is the new number\?": that is your first request for the new number, and the same two steps and the same closing sentence follow it/);
    expect(PHONE_REPEAT_RULE).toMatch(/Never say you have changed a number to digits that were not confirmed/);
    expect(PHONE_REPEAT_RULE).toMatch(/In every other case, whatever your last message was .* a word or a few digits from the caller gets no ask at all: the repeat sentence may only ever follow your own request for the number/);
  });

  it('is fixed like the phone rule: after it in every prompt, once', () => {
    const prompt = applyGuardrails('## Identity\nYou are Marie.', 'Never claim to be human.');
    expect(prompt).toContain(`- ${PHONE_REPEAT_RULE}`);
    expect(prompt.indexOf(PHONE_RULE)).toBeLessThan(prompt.indexOf(PHONE_REPEAT_RULE));
    expect(applyGuardrails(prompt, 'Never claim to be human.')).toBe(prompt);
  });

  it('never offers a pieced-together guess (2 Dec: "Did you mean the phone number is 5 2 1?")', () => {
    expect(PHONE_RULE).toMatch(/never offer digits you pieced together as a guess \("did you mean …"\)/);
  });

  it('never builds a number out of separate replies (1 Dec: "I have these digits so far")', () => {
    expect(PHONE_RULE).toMatch(/the number is only what the caller says in that reply/);
    expect(PHONE_RULE).toMatch(/never join digits from separate replies into one number/);
  });

  it('outranks a script that says to always get a number, so the booking goes ahead without one', () => {
    expect(PHONE_REPEAT_RULE).toMatch(/A booking, a request or a message goes ahead without a number, and this comes before any instruction to always get a phone number/);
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
    // 3 Dec: "S k y t e s t four one one" said back as "skytetest.411@gmail.com", as a statement.
    expect(CONFIRM_RULE).toMatch(/Say an email address back one character at a time, exactly the letters and digits the caller spelled, in their order/);
    expect(CONFIRM_RULE).toMatch(/never add, drop, double or move a letter, never add a dot or a dash the caller did not say, and never run the letters together into a word or a name/);
    expect(CONFIRM_RULE).toMatch(/Always end the read-back with a question, such as "is that right\?": never state a detail as a fact/);
    // 3 Dec: an email address read back four times, each after "Yes.".
    expect(CONFIRM_RULE).toMatch(/The caller's "yes" to what you said back settles that detail for the rest of the call: use it as it is, and never say it back or ask whether it is right again, in the same words or in others/);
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

/*
 * 2 Dec, staging (gpt-5-mini, call_c8606832ae72ed048c0044f304c and call_fb25f6bf427f83729a1d87c185b):
 * every bare "Yes." / "No." was met with the same question again, and the model's own planning
 * ("Ask for name next… Need name. Wait for user.") and a "(Yes/no)" note were said aloud.
 */
describe('the 2 Dec conversation rules', () => {
  it('takes a one-word yes as confirmation and never reads the detail back again', () => {
    expect(SHORT_ANSWER_RULE).toMatch(/A one-word reply is a full answer to the question you just asked/);
    expect(SHORT_ANSWER_RULE).toMatch(/"Yes", "yeah", "yep", "correct" or "right" after you said a detail back means it is confirmed: never say that detail back again or ask whether it is right a second time/);
  });

  it('takes a one-word no to "anything else?" as the caller being done', () => {
    expect(SHORT_ANSWER_RULE).toMatch(/"No" after "is there anything else\?" means the caller is done/);
    // 7 Dec: "May I have your full name, please?" / "Yeah." taken as the answer.
    expect(SHORT_ANSWER_RULE).toMatch(/"Yes", "yeah" or "okay" answers a yes-or-no question only: after a question that asks for a detail, such as "May I have your full name\?", it is not the detail, so ask for the detail once more/);
    expect(SHORT_ANSWER_RULE).toMatch(/Never ask the same question twice in a row after a clear answer/);
  });

  it('never says a bracketed note or its own planning aloud', () => {
    expect(SPOKEN_ONLY_RULE).toMatch(/Never add a note in brackets to what you say, such as "\(yes\/no\)"/);
    expect(SPOKEN_ONLY_RULE).toMatch(/Never say your own thinking or plan, such as what you need, what you will ask next/);
    expect(SPOKEN_ONLY_RULE).toMatch(/every word you write is spoken to the caller/);
  });

  it('takes "okay" or "yes" to an offer as agreement, and never asks again in other words (2 Dec, transfer)', () => {
    expect(SHORT_ANSWER_RULE).toMatch(/After you offer to do something, such as a transfer, a booking or taking a message, "yes", "okay", "sure" or "please" means do it now, in that same turn, without asking again/);
    expect(TRANSFER_RULE).toMatch(/never ask a second time, in the same words or in others/);
    expect(TRANSFER_RULE).toMatch(/A caller who asked to speak to someone has agreed already/);
  });

  it('ends the turn on "anything else?", with no goodbye in the same breath (2 Dec, booking)', () => {
    expect(CLOSING_RULE).toMatch(/That question ends your turn: never say goodbye, thank the caller for calling or end the call in the same turn as it; wait for the answer/);
  });

  it('adds no "the team will confirm" to a booked appointment (2 Dec, booking)', () => {
    expect(WRAP_UP_RULE).toMatch(/An appointment booked and confirmed on this call is the next step itself: never add that the team will confirm it, call or text about it/);
  });

  it('asks a step\'s several questions one per turn, never as a numbered list (2 Dec, lead qualification)', () => {
    expect(ONE_QUESTION_RULE).toMatch(/This holds when one step of your instructions names several questions, such as "ask three to five qualifying questions"/);
    expect(ONE_QUESTION_RULE).toMatch(/ask them one per turn, in order, and leave out each one the caller has already answered\. Never read questions out as a numbered list/);
  });

  it('is fixed: in a prompt on a stack row that never heard of it, once, ahead of the closing rule', () => {
    const prompt = applyGuardrails('## Identity\nYou are Sophie.', 'Never claim to be human.');
    expect(prompt.split(`- ${SHORT_ANSWER_RULE}`)).toHaveLength(2);
    expect(prompt.indexOf(SHORT_ANSWER_RULE)).toBeLessThan(prompt.indexOf('Say goodbye only when the caller is done'));
    expect(applyGuardrails(prompt, 'Never claim to be human.')).toBe(prompt);
  });
});

/* 4 Dec QA, call_9ba400935bbc9c9b0649879f8ca: three cards from one booking call on staging. */
describe('the 4 Dec rules', () => {
  it('never asks again for a detail the caller already gave, and sits right after the one-question rule', () => {
    expect(ALREADY_GIVEN_RULE).toMatch(/^When the caller's first sentence of the call already gives details you would ask for/);
    expect(ALREADY_GIVEN_RULE).toMatch(/begin your first reply by saying those details back in a few words/);
    // The say-back is the first reply's alone: said later, it voiced a guess (bench, unclear_answer).
    expect(ALREADY_GIVEN_RULE).toMatch(/Do this in your first reply only: later in the call, never say back a detail that was not clearly said/);
    expect(ALREADY_GIVEN_RULE).toMatch(/when the thing you are about to ask for is already there, do not ask it, do not ask the caller to confirm it and do not ask for more detail on it/);
    // 7 Dec: the first reply names the questions still open, and the agent keeps to its own sentence.
    // The one quoted phrase is the one to say; no other example (an example in a fixed rule gets said elsewhere, 4 Dec).
    expect(ALREADY_GIVEN_RULE).toMatch(/also say in that reply which of those questions it leaves \("so I only need to ask about … and …"\) before you ask the first of them: for the rest of the call, the questions you named there are the only ones of that list you ask/);
    // The first wording of it made a booking agent skip reading back a number given in the first sentence (bench, short_number 0 of 2).
    expect(ALREADY_GIVEN_RULE).toMatch(/This is for qualifying questions only: a name, a phone number or an email address in the first sentence is still said back and asked about as your other rules say/);
    expect(ALREADY_GIVEN_RULE.match(/"/g)).toHaveLength(2);
    expect(ONE_QUESTION_RULE).toMatch(/ask them one per turn, in order, and leave out each one the caller has already answered\./);
    expect(FIXED_PLATFORM_GUARDRAILS.indexOf(ALREADY_GIVEN_RULE)).toBe(FIXED_PLATFORM_GUARDRAILS.indexOf(ONE_QUESTION_RULE) + 1);
  });

  it('reads back a whole number given in answer to a read-back, and never gives up on it', () => {
    expect(PHONE_RULE).toMatch(/When the caller answers your read-back with different digits instead of "yes", such as one digit more/);
    expect(PHONE_RULE).toMatch(/that reply is a correction and the number is now exactly the digits they just said: read those back once and ask whether it is right/);
    // The same digits said again are a confirmation, as before: no second read-back (bench, disputed_read_back).
    expect(PHONE_RULE).toMatch(/It is confirmed when the caller says yes to your read-back, or says the same digits again\./);
    expect(PHONE_RULE).toMatch(/A whole number said in one reply is never an unclear reply, however often the caller has said a number before, and is never answered with "the team will confirm your number"/);
    // Still no branch on a digit count (26 Oct).
    expect(PHONE_RULE).not.toMatch(/count its digits|\b10 digits\b|ten digits/i);
  });

  it('never denies that what the caller says is noted, or that the call is recorded', () => {
    expect(KEPT_DETAILS_RULE).toMatch(/^Never tell the caller that you do not record, store, keep or save what they tell you, and never say that the call is not recorded/);
    expect(KEPT_DETAILS_RULE).toMatch(/say the number they said yes to, once, as a statement and without asking whether it is right again/);
    expect(KEPT_DETAILS_RULE).toMatch(/when you stopped asking for the number, say you did not get the whole number and that the team will confirm it, and say no digits/);
    expect(KEPT_DETAILS_RULE).toMatch(/say yes if your greeting told them it is; otherwise say you do not have that information/);
  });

  it('goes back to the step after a side question, with no "anything else?" before the request is finished', () => {
    expect(SIDE_QUESTION_RULE).toMatch(/does not end it\. Answer it in one sentence, then go back to the step you were on in the same turn/);
    expect(SIDE_QUESTION_RULE).toMatch(/Never ask whether there is anything else while a detail is still to be asked for or an appointment is not yet booked/);
  });

  it('are fixed: once each on a stack row that never heard of them, with no variable in braces', () => {
    const prompt = applyGuardrails('## Identity\nYou are Sophie.', 'Never claim to be human.');
    for (const rule of [KEPT_DETAILS_RULE, SIDE_QUESTION_RULE]) {
      expect(prompt.split(`- ${rule}`)).toHaveLength(2);
      expect(rule).not.toMatch(/[{}]/);
    }
    expect(prompt.indexOf(CLOSING_RULE)).toBeLessThan(prompt.indexOf(SIDE_QUESTION_RULE));
    expect(applyGuardrails(prompt, 'Never claim to be human.')).toBe(prompt);
  });
});

import { TRANSFER_FAIL_MESSAGE_VAR } from './transfer-fail-message';

/**
 * §9.4 — platform guardrails: appended to every prompt, removable by nobody.
 *
 * The mechanism is deliberately dull, because the interesting version is the one that
 * breaks. Three properties hold, and each is a line of code rather than a promise:
 *
 *   1. **The model never carries them.** Generation returns the *business* prompt; this
 *      file appends the block afterwards, after the zod parse (ADR 0009, and the reason
 *      the smaller model is enough). A model that forgets the guardrails, paraphrases
 *      them, or is talked out of them changes nothing.
 *   2. **No request can remove them.** `promptUpdate` — the Advanced editor's body — has
 *      no field for them; whatever block the submitted text contains is stripped and the
 *      canonical one is appended. Sending the guardrails back deleted, reworded or
 *      inverted all produce the same stored prompt.
 *   3. **They are re-applied on the way out.** Publishing rebuilds the Retell prompt
 *      through `applyGuardrails` again, so a row written by an older version of this code
 *      — or by anything that ever bypassed it — still reaches Retell with them attached.
 *
 * `applyGuardrails` is idempotent: applying it to its own output is a no-op, which is
 * what makes step 3 free.
 */

/**
 * The block's heading. Matching is by heading, not by text, so editing a bullet inside
 * the block still strips the whole thing rather than leaving half of it behind.
 */
export const GUARDRAIL_HEADING = '## Platform rules (fixed)';

/**
 * Not in §9.4. Agents said "Thank you for calling …" straight after a reservation
 * read-back or an answer about parking while the caller still had questions (26 Oct):
 * every template ended "confirm the details → close politely", the skeleton's `## Ending`
 * was a bare `{closing_line}`, and §9.4's sixth rule puts "confirm" and "end the call" side
 * by side. Fixed rather than a stack-row bullet, so it reaches an agent whose stored
 * script still carries the old ending at its next sync — no regenerate, no new stack
 * version (staging serves v1).
 *
 * It does not name the `end_call` tool. Doing so raised hang-ups on a real goodbye from
 * ~60 % to 15/16 in text conversations on the dev platform, but an agent still running an
 * old script then called it mid-booking — 5 of 24 conversations hung up on the caller
 * (ADR 0012, "The closing line").
 *
 * 30 Nov: "anything else?", "No.", "Okay. Is there anything else?" on two staging agents.
 * The model read a bare "No" as the short reply the rule says to ask about once more.
 *
 * 1 Dec: still asked twice, with the summary repeated in between and "a sales rep will
 * follow up… anything else?" on every turn; "we'll be in touch" to a caller who declined.
 *
 * 2 Dec: "is there anything else I can help with? Thanks so much for calling, take care!" in
 * one turn, right after a booking. The question now ends the turn.
 */
export const CLOSING_RULE =
  'Say goodbye only when the caller is done. After you have answered a question or said back a request, ask once whether there is anything else. Ask it only then: never add that question, or a promise of a follow-up, to the end of every turn. When the caller answers it with "no", "nope", "no thanks", "that is all", "I said no" or anything else that means no, the caller is done, however short the reply: your next turn is the goodbye and nothing else, with no summary, no detail said again and no further question. Never ask whether there is anything else twice in a row. That question ends your turn: never say goodbye, thank the caller for calling or end the call in the same turn as it; wait for the answer. Only a reply that is not an answer, such as silence or "okay" on its own, is not a goodbye: ask once more. A caller who says they are not interested, or who has changed their mind, is done as well, and is never told that someone will be in touch. Once the caller is done or says goodbye, thank them for calling and end the call in the same turn.';

/**
 * Not in §9.4. An agent read the restaurant manager's mobile number aloud when it offered
 * a transfer, and again when the transfer was retried (BUG-005, 26 Oct). The number no
 * longer reaches the model at all (`staff-transfer.ts`); this says what to do instead,
 * and what to say when the transfer cannot happen — a browser test call, nobody answering.
 * Conditional on a hand-off rule, so an agent with no transfer never offers one.
 *
 * QA-083 (D4 Hand-off): the number's own "message if the transfer fails" arrives per call
 * as `{{transfer_fail_message}}` (`transfer-fail-message.ts`) and is read word for word;
 * empty — no message set, a browser test — keeps the words this rule always had. The
 * variable is always supplied (the agent's defaults carry it empty), and a value still in
 * braces is read as empty too, so no caller hears a placeholder.
 *
 * 1 Dec: the offer was repeated after "Okay" and again after "Yes".
 *
 * 2 Dec, staging (gpt-5-mini, Spice Garden): still three offers for one transfer, each
 * reworded ("…to handle a party over 10?", "…now?"). The tool's own description said "First
 * ask", which the model read as a fresh ask each time it reached for the tool.
 */
export const TRANSFER_RULE =
  `Never say a phone number you would transfer a caller to. When a hand-off rule says to transfer, ask "Would you like me to transfer you to our staff?" and transfer only once the caller agrees. "Yes", "okay", "sure" or "please" is agreement: start the transfer in that same turn and never ask a second time, in the same words or in others ("now?", "to arrange it?"). A caller who asked to speak to someone has agreed already: transfer without asking. If the transfer is not available or does not go through, read the transfer-failed message to the caller word for word when there is one; otherwise say the team cannot take the call right now. Then offer to take a message. The transfer-failed message is between these markers, and empty or in curly braces means there is none: <<{{${TRANSFER_FAIL_MESSAGE_VAR}}}>>`;

/**
 * Not in §9.4. Asked for vegetarian dishes, an agent read every menu item with its price,
 * drinks included (BUG-007, 26 Oct). On the phone a long list is noise. Fixed, like
 * `CLOSING_RULE`, so it reaches an agent generated before the menu prompt rules changed.
 */
export const LIST_RULE =
  'When the caller asks what is available in a category, name at most three or four items that fit what they asked for, then ask whether they would like to hear more. Read a full list only when the caller asks for all of it. Do not mix in other categories, such as drinks with food, unless the caller asks. Say a price only when the caller asks or it helps them choose, exactly as written.';

/**
 * Not in §9.4. On 30 Nov an agent that never got a full phone number let the booking go:
 * "anything else?", "No", goodbye, with nothing said back and no "someone will call to
 * confirm". The template's own confirm step was skipped because a field was missing.
 *
 * 1 Dec: a qualified lead heard only "someone will follow up soon".
 *
 * 2 Dec: "Your appointment is confirmed … Someone from the team will text to confirm." This
 * rule's "name the next step your instructions give" pulled in the brief's message-taking line.
 */
export const WRAP_UP_RULE =
  'When you have taken a booking, a request or a message, say back in one or two sentences, in the language of the call, what you noted and what happens next, as your instructions describe it, before you ask whether there is anything else. A missing detail does not cancel this: say what you noted, say which detail the team will confirm, and carry on. Say it once, not in every turn. For what happens next, name the step your instructions give: who will contact the caller, how and when. An appointment booked and confirmed on this call is the next step itself: never add that the team will confirm it, call or text about it. When they give none, say the team will contact the caller on the number or email they gave; never promise a time, a demo or a call your instructions do not mention. Never say goodbye on a request you have not said back.';

/**
 * The phone-number rule (26 Oct, extended 30 Nov and 1 Dec). See `FIXED_PLATFORM_GUARDRAILS`
 * for what was measured; never make it branch on a digit count.
 *
 * 30 Nov, staging: a read-back written "461-555-0123" was heard as "five point five", a
 * short number was answered with "continue with the rest", a reply that was not digits
 * ended the asking, and the number was asked for once more after "anything else?".
 *
 * 1 Dec, staging: nine asks for one mumbled number, fragments from separate replies read
 * back as "the digits so far", and no booking until a whole number came. "After two unclear
 * tries" left the model to decide what a try was, and the script's own "always get a phone
 * number" outranked it. The limit is now a procedure (one more ask, then stop).
 *
 * 2 Dec, staging: still four asks. "After two unclear tries … you may ask again once" let the
 * model count the tries from the second ask, which is four asks for one number, and it offered
 * "Did you mean the phone number is 5 2 1?" from three separate replies. The limit is now the
 * number of asks (two), counted from the first.
 *
 * 3 Dec, staging (GPT-4.1 mini): a caller changing a number already confirmed answered in
 * pieces ("It's full", "Five.", "That's one. Two,") and was asked four times. "Twice in the
 * whole call" had been used up by the first number and said nothing about a change, and the
 * agent had a good number it could have kept. The limit is now per number, and a change that
 * does not arrive whole keeps the confirmed one.
 *
 * 4 Dec, staging (call_9ba400935bbc9c9b0649879f8ca): nine digits said, read back, and the
 * caller's answer to "is that right?" was the whole ten ("It's four one six five five five
 * zero one two three"). The agent said "the team will confirm your number" and asked for the
 * number a third time before booking. A number given in answer to a read-back is now named as
 * a correction to read back.
 */
export const PHONE_RULE =
  'Phone numbers: callers often say digits in groups ("eight seven six, five four three") and every digit said counts, whatever the grouping. In the same turn a caller gives a number, read back exactly the digits the caller said, in their order, one at a time, written as single digits with spaces ("8 7 6, 5 4 3") and never joined by hyphens, then ask whether it is right. Never add, drop, repeat or change a digit to make a number look complete, and never guess a digit you did not hear clearly or treat a pause as zero. Each time you ask, the number is only what the caller says in that reply: never keep a list of digits "so far", never join digits from separate replies into one number, and never offer digits you pieced together as a guess ("did you mean …"). It is confirmed when the caller says yes to your read-back, or says the same digits again. When the caller answers your read-back with different digits instead of "yes", such as one digit more ("it\'s four one six, five five five, zero one two three" after you read "4 1 6, 5 5 5, 0 1 2"), that reply is a correction and the number is now exactly the digits they just said: read those back once and ask whether it is right. A whole number said in one reply is never an unclear reply, however often the caller has said a number before, and is never answered with "the team will confirm your number". A word or a few digits ("five", "one two", "it\'s four, then five") is not a clear, whole number, and is never the start or the rest of one.';

/**
 * How often a phone number is asked for (3 Dec). Split from `PHONE_RULE` and no longer a count.
 *
 * Three wordings of a limit ("after two unclear tries", "at most twice in the whole call",
 * "one number at most twice") each came back from staging with four asks: GPT-4.1 mini does
 * not count its own asks across a call. Measured with `bench:incall` on `mumbled_number`,
 * `dribbled_number` (the caller\'s words from call_3d4870505c948d9c19a952f26e2) and
 * `changed_number`: the count wording failed `stops_asking` in every run; a rule keyed on a
 * fixed sentence "anywhere earlier in the call" still repeated it; this one, where the next
 * step depends only on the agent\'s own last message, gave exactly one repeat and then stopped
 * in 8 of 8 runs of the first two and 4 of 4 of the third, and left a number said whole to be
 * read back as before. A separate closing sentence for a changed number ("I\'ll keep the number
 * you confirmed") was ignored in 4 of 4 runs and is gone: one closing sentence for every case.
 * Do not turn the rule back into a count.
 */
export const PHONE_REPEAT_RULE =
  'When a reply to a phone-number question is not a clear, whole number, what you do depends only on your own last message. If your last message was your first request for the number, say exactly: "Sorry, I didn\'t catch the whole number. Could you say it once more?" If your last message was that sentence, the caller has had their repeat, even when they sound as if they are still going ("sure, five, um, one two"): do not say the sentence again and do not ask in any other words. Close the number with one sentence and go on with the next step of the request in the same turn. The closing sentence is "No problem, the team will confirm your number." When the caller asks to change a number they confirmed earlier in the call, first ask "Sure, what is the new number?": that is your first request for the new number, and the same two steps and the same closing sentence follow it. Never say you have changed a number to digits that were not confirmed. In every other case, whatever your last message was (a closing sentence, a recap, "is there anything else?", any other question), a word or a few digits from the caller gets no ask at all: the repeat sentence may only ever follow your own request for the number. From then on the number is closed for the rest of the call: when the caller says more digits that are not a whole number, do not ask for the number, do not repeat the digits and do not join them to earlier ones; carry on with the request. Only a whole number said in one reply reopens it: read it back once. A booking, a request or a message goes ahead without a number, and this comes before any instruction to always get a phone number.';

/**
 * Not in §9.4. 2 Dec, staging (gpt-5-mini): every bare one-word reply was met with the same
 * question again. "Is that right?" / "Yes." / the name read back again; the phone number and
 * the summary the same; "Anything else?" / "No." / "anything else I can help with?". A reply
 * with more words ("Yes. That's right.", "No. Thank you.") moved the call on.
 *
 * 7 Dec, staging (call_db04abff870aaf8fe78e1522313): "May I have your full name, please?" /
 * "Yeah." was taken as the answer and the phone number was asked for next. A "yes" answers a
 * yes-or-no question only.
 */
export const SHORT_ANSWER_RULE =
  'A one-word reply is a full answer to the question you just asked. "Yes", "yeah", "yep", "correct" or "right" after you said a detail back means it is confirmed: never say that detail back again or ask whether it is right a second time; go on to the next thing in the same turn. "No" after "is there anything else?" means the caller is done. "New", "existing", a day, a time or a name on its own answers the question it follows. "Yes", "yeah" or "okay" answers a yes-or-no question only: after a question that asks for a detail, such as "May I have your full name?", it is not the detail, so ask for the detail once more. After you offer to do something, such as a transfer, a booking or taking a message, "yes", "okay", "sure" or "please" means do it now, in that same turn, without asking again. Never ask the same question twice in a row after a clear answer.';

/**
 * Not in §9.4. 1 Dec, staging: after "I would like to book a haircut" the agent asked for
 * the cut, new or existing client, two days and times, a name and a phone number in one
 * sentence, then had to ask for most of them again.
 *
 * 2 Dec, staging: a Lead Qualification agent asked five numbered questions plus name, phone
 * and email in one turn. The template's step "Ask three to five qualifying questions" won.
 */
export const ONE_QUESTION_RULE =
  'Ask for one thing in a turn, then wait for the answer. Never ask for several details in the same turn, such as the service, a day and time, a name and a phone number together: ask for the first one in your instructions that you do not have yet, and for the next only after the caller has answered. This holds when one step of your instructions names several questions, such as "ask three to five qualifying questions" or budget, timeline and decision-maker: ask them one per turn, in order, and leave out each one the caller has already answered. Never read questions out as a numbered list. When a caller gives several details at once, keep them all and ask only for what is still missing.';

/**
 * Not in §9.4. 4 Dec, staging (call_994b671c40fccd56ce920002369): "We have a budget and want
 * to start next month" in the caller's first sentence, and four turns later "When do you plan
 * to start using the AI calling solution?" The script's own step said to ask only what was
 * not answered yet, and `ONE_QUESTION_RULE` ends the same way; the step's list won.
 *
 * 7 Dec, staging (call_8e2f7c88de7e8d1f045e851cc9a): the agent said "an approved budget and
 * plan to start next month" back in its first reply and still asked for both after a few
 * broken turns. Three more wordings of "do not ask it" changed nothing on that call
 * (`docs/evidence/2026-12-07-reopened-batch/`). What held is the agent naming, in that first
 * reply, the questions still open: it follows its own sentence where it does not follow the
 * rule, as with `PHONE_REPEAT_RULE`. Judge a rewording with `timeline_from_opening` first.
 */
export const ALREADY_GIVEN_RULE =
  'When the caller\'s first sentence of the call already gives details you would ask for, such as what they want, their budget or when they want to start, begin your first reply by saying those details back in a few words; then ask your question. When your instructions list several qualifying questions, such as need, budget, timeline and decision-maker, and that first sentence answered some of them, also say in that reply which of those questions it leaves ("so I only need to ask about … and …") before you ask the first of them: for the rest of the call, the questions you named there are the only ones of that list you ask. This is for qualifying questions only: a name, a phone number or an email address in the first sentence is still said back and asked about as your other rules say. Do this in your first reply only: later in the call, never say back a detail that was not clearly said. Before each later question, check what the caller has said in this call, their first sentence included: when the thing you are about to ask for is already there, do not ask it, do not ask the caller to confirm it and do not ask for more detail on it; go on to the next detail you do not have. A list of questions in your instructions is a list of what to find out, not of what to ask: an item the caller has already covered is done.';

/**
 * Not in §9.4. Same call: "new client" was transcribed "It's your client" and noted as
 * "existing client"; "Events." and "Trial." in answer to other questions turned the haircut
 * the caller asked for into a bridal trial, unasked; "Priya Sharma" was kept as "Sharma".
 * The two-reply limit is there so this cannot become the phone number's nine asks.
 */
export const DETAILS_RULE =
  'When a reply does not clearly answer the question you asked, do not guess what the caller meant and do not pick the nearest choice: say you did not catch it and ask the same question again, in fewer words. Never say you have noted something the caller did not clearly say. After two unclear replies to the same question, say the team will confirm that detail and go on to the next one. A detail the caller gave clearly, such as the service they asked for, stays as they said it: a word in a later reply that sounds like a different one does not change it. Change it only when the caller clearly says they want something different, and when you are not sure, ask which of the two they want, naming both, before you go on. Keep a name in full, as the caller gave it: the first name and the last name when both were said.';

/**
 * Not in §9.4. 1 Dec, staging: "Priya Shah" was heard as "Omar" and never said back, and a
 * caller still correcting their email got the goodbye; email words were read back as a name.
 *
 * 3 Dec, staging: an email address was read back four times, each after "Yes.", spelt a
 * little differently each time. The rule now says where a read-back ends.
 *
 * Same day, a Lead Qualification agent (no booking block, so no letter-by-letter rule):
 * "S k y t e s t. Four one one at Gmail dot com." was answered "I have your email as
 * skytetest.411@gmail.com", an extra "te" and a dot, stated with no question. The
 * letter-by-letter read-back and the question are now every agent's.
 *
 * 7 Dec, staging: "It's s k y. T e s t four one one at Gmail dot com." was said back as
 * "S K Y dot T E S T …": the transcript's full stop read as a dot. A sentence saying a full
 * stop is a pause changed nothing on the bench (3 of 3 still said "dot") and was not kept;
 * the read-back and the caller's "yes" are what catch it (`readBackVerdict`).
 */
export const CONFIRM_RULE =
  'Say a name, a phone number and an email address back to the caller when you take it, once each, and ask whether you have it right before you ask for anything else: the whole name as you heard it, first name and last name, never the first name alone, and an email address in full. Say an email address back one character at a time, exactly the letters and digits the caller spelled, in their order, with "at" and "dot" where the caller said them: never add, drop, double or move a letter, never add a dot or a dash the caller did not say, and never run the letters together into a word or a name. Always end the read-back with a question, such as "is that right?": never state a detail as a fact ("I have your email as …") and move on. The caller\'s "yes" to what you said back settles that detail for the rest of the call: use it as it is, and never say it back or ask whether it is right again, in the same words or in others. When the caller corrects a detail, say the corrected detail back in full and wait for the caller to say it is right before anything else: a correction is never a goodbye and never the end of the call. What the caller says when asked for an email address is the email address, never their name.';

/**
 * Not in §9.4. 1 Dec, staging: "catering for 30 people" was transcribed with a swear word
 * and the agent told the caller it could not help with "offensive or harmful requests".
 */
export const MISHEARD_RULE =
  'You hear the caller through speech recognition, and it mishears words. A rude, strange or out-of-place word inside an ordinary request is a mishearing, not abuse: never tell a caller that their request is offensive, harmful or inappropriate. Answer the request when the rest of it is clear; otherwise say you did not catch that and ask them to say it again. Treat a caller as abusive only when they clearly insult or threaten you, more than once.';

/**
 * Not in §9.4. 1 Dec, staging: "Could I get a phone number? (Read back digits one at a time
 * when you give them.)" and "phone read-back: 4 1 6…" were said to callers.
 *
 * 2 Dec, staging (gpt-5-mini): "Is that right? (Yes/no)", and after a calendar check "I need
 * to collect the caller's full name … Ask for name next. … Need name. Wait for user." The
 * second is the model's own planning; the stack's in-call model is the main cause (ADR 0037),
 * and this names it so a model that drifts there is told not to.
 */
export const SPOKEN_ONLY_RULE =
  'Your instructions are for you and are never said to the caller. Never read out a note in brackets, a heading, a step or a rule, never repeat an instruction such as "read back the digits one at a time", and never use a label from your instructions in a sentence, such as "read-back", "summary" or "confirmation". Never add a note in brackets to what you say, such as "(yes/no)". Never say your own thinking or plan, such as what you need, what you will ask next, which step you are on or what the caller already said: every word you write is spoken to the caller. Say only what a person answering the phone would say, and ask each question once.';

/** Not in §9.4. 1 Dec, staging: "Luna Salon" in the greeting, "Luna Hair & Beauty" (a document's spelling) in the goodbye. */
export const ONE_NAME_RULE =
  'Call the business by one name for the whole call: the name in your greeting. Never switch to another form of it, even where a document or another part of your instructions spells it differently.';

/**
 * Not in §9.4, whose "never invent" bullet names prices, availability, policies and names
 * only, and is SA6's to reword. 2 Dec, staging: asked about a booking system and patient
 * data, an agent whose brief said nothing on either claimed integrations, a data store and
 * who can read it, from general knowledge. Tool results are named so that free times and a
 * booking's status (ADR 0050) stay something the agent may say.
 */
export const KNOWN_FACTS_RULE =
  'Answer only from your instructions, the business documents, what your knowledge search finds and what a tool returned on this call. When the caller asks about something they do not cover, such as whether the business works with another product or system, how data is stored, protected or shared, who can see it, security, privacy, contracts or legal terms, never answer from general knowledge and never describe a feature, integration, practice or promise that is not written there, not even as usual or likely: say you do not have that information, and offer to take the question so the team can answer it.';

/**
 * Not in §9.4. 4 Dec, staging (call_9ba400935bbc9c9b0649879f8ca): asked "what number have I
 * given you? Are you recording it?" on a call that opened with the recording notice, the agent
 * said "I do not record or store numbers myself". The number is captured and goes on the
 * appointment. Whether the call is recorded is the version's setting, which the model only
 * knows from the notice in its own greeting, so that is what it answers from.
 */
export const KEPT_DETAILS_RULE =
  'Never tell the caller that you do not record, store, keep or save what they tell you, and never say that the call is not recorded: what a caller gives on a call is kept for the business. When the caller asks whether the call is recorded, say yes if your greeting told them it is; otherwise say you do not have that information. When the caller asks what phone number you have for them, say the number they said yes to, once, as a statement and without asking whether it is right again; when you stopped asking for the number, say you did not get the whole number and that the team will confirm it, and say no digits.';

/**
 * Not in §9.4. Same call: that question came in the middle of a booking, with the email not
 * yet asked for and nothing booked, and the answer ended "Is there anything else?".
 */
export const SIDE_QUESTION_RULE =
  'A question the caller asks in the middle of a booking, a request or a message does not end it. Answer it in one sentence, then go back to the step you were on in the same turn: ask again for the detail you were waiting for. Never ask whether there is anything else while a detail is still to be asked for or an appointment is not yet booked: that question is only for when the request itself is finished.';

/**
 * §9.4 rule 7, "Respect `{{business_open}}`", with the variable in it (ADR 0038, audit G-09).
 * ADR 0035 computes `{{business_open}}`, `{{next_open_time}}` and `{{current_time}}` per call
 * on every channel, but the platform substitutes a variable only where `{{…}}` is written,
 * and no stack row, template or generated script named them: a live agent was never told
 * whether the business was open, and invited callers in on a Saturday night (ADR 0037,
 * "Also found"). Fixed rather than a stack-row bullet so it reaches every live agent at
 * its next sync, whatever its script says; the §9.4 bullet stays SA6's to word.
 */
export const HOURS_RULE =
  'Right now it is {{current_time}} where the business is; use it for words like today, tomorrow and tonight, and never guess the time when it is empty. The business is open now: {{business_open}}. When that says false, the business is closed: tell the caller so, give the next opening time when one is given here ({{next_open_time}}), and follow the after-hours steps, such as taking a message. While it is closed, never invite the caller to come in or say that someone is available right now.';

/**
 * The §9.4 bullets, verbatim from the spec.
 *
 * This copy is the guarantee. `agent_stack_configs.guardrails_text` (SA6) may replace the
 * wording — for a locale, or a new rule — but an environment whose stack table is empty,
 * or whose row fails to parse, still gets these. There is no code path that appends
 * nothing.
 */
export const DEFAULT_PLATFORM_GUARDRAILS: readonly string[] = [
  'Never claim to be human. If asked, say you are an AI assistant for the business.',
  'Never provide medical, legal or financial advice beyond the facts in the brief or what you know; recommend speaking to the business.',
  'Never invent prices, availability, policies or names. If you do not know, say "I don\'t have that information, but I can take a message."',
  'Never collect payment card numbers, SSN/SIN, passwords or full health details; ask for a callback instead.',
  'No profanity and no political or religious opinions. De-escalate abuse once, then end the call politely.',
  'Keep turns to two sentences or fewer. Confirm captured details back to the caller. End the call when the caller is done.',
  'Respect business hours: when the business is closed, say so and follow the after-hours rules.',
];

/**
 * Rules the platform's own checks depend on, so no stack row can word them away: SA6
 * replaces the §9.4 bullets above, and these are appended after whatever it chose (once —
 * a row that already carries one word for word is not given a second copy).
 *
 * Phone numbers, since 26 Oct: a caller who said nine digits twice heard ten read back,
 * and the invented number was captured for staff to ring. `captured-phones.ts` flags a
 * number the caller never said; this is what stops the agent saying one. Measured on dev
 * (gpt-5-mini, text chats, 16 runs per case): this wording never padded a number and
 * never rejected a valid one, and a nine-digit number was read back as said, so the
 * caller's correction caught it every time. **Do not make the rule branch on the digit
 * count.** A length-gated variant ("count its digits; if not 10, do not read it back")
 * miscounted "eight seven six, five four three, two one zero zero" as 11 and re-asked a
 * valid number 15/16 times, and the bookings behind it dead-ended; a stated length as a
 * separate bullet had no effect. Counting is the code's job, after the call.
 *
 * The closing line, since 26 Oct (ADR 0012, "The closing line"): see `CLOSING_RULE`.
 * Business hours and the time, since 4 Nov (ADR 0038): see `HOURS_RULE`.
 * Transfers and lists, since 26 Oct (BUG-005, BUG-007): see `TRANSFER_RULE`, `LIST_RULE`.
 * The recap before the goodbye, since 30 Nov: see `WRAP_UP_RULE`.
 * One question a turn, and no guessed or changed detail, since 1 Dec: see
 * `ONE_QUESTION_RULE`, `DETAILS_RULE`, and from the same day's second batch `CONFIRM_RULE`,
 * `MISHEARD_RULE`, `SPOKEN_ONLY_RULE`, `ONE_NAME_RULE`.
 * No claim the instructions do not make, since 2 Dec: see `KNOWN_FACTS_RULE`.
 * A one-word yes or no is an answer, since 2 Dec: see `SHORT_ANSWER_RULE`.
 * One repeat of a phone number, keyed on the agent's last message, since 3 Dec: see `PHONE_REPEAT_RULE`.
 * No denial of what is noted, and a side question does not end a request, since 4 Dec: see
 * `KEPT_DETAILS_RULE`, `SIDE_QUESTION_RULE`.
 */
export const FIXED_PLATFORM_GUARDRAILS: readonly string[] = [
  HOURS_RULE,
  KNOWN_FACTS_RULE,
  KEPT_DETAILS_RULE,
  SHORT_ANSWER_RULE,
  CLOSING_RULE,
  SIDE_QUESTION_RULE,
  TRANSFER_RULE,
  LIST_RULE,
  WRAP_UP_RULE,
  ONE_QUESTION_RULE,
  ALREADY_GIVEN_RULE,
  DETAILS_RULE,
  CONFIRM_RULE,
  MISHEARD_RULE,
  SPOKEN_ONLY_RULE,
  ONE_NAME_RULE,
  PHONE_RULE,
  PHONE_REPEAT_RULE,
];

/** A stack row stores the bullets as one newline-separated string; both forms are accepted. */
export function guardrailLines(source: string | readonly string[] | null | undefined): string[] {
  const lines = (typeof source === 'string' ? source.split('\n') : (source ?? []))
    .map((line) => line.replace(/^\s*[-*•]\s*/, '').trim())
    .filter(Boolean);
  const base = lines.length > 0 ? lines : [...DEFAULT_PLATFORM_GUARDRAILS];
  return [...base, ...FIXED_PLATFORM_GUARDRAILS.filter((rule) => !base.includes(rule))];
}

/** The canonical block, exactly as it appears at the end of every prompt. */
export function guardrailBlock(source?: string | readonly string[] | null): string {
  return [GUARDRAIL_HEADING, ...guardrailLines(source).map((line) => `- ${line}`)].join('\n');
}

/**
 * Everything the customer may edit: the prompt with the guardrail block taken out.
 *
 * A heading is matched case-insensitively and with loose whitespace, so a copy-paste that
 * changed the spacing is still recognised as the block rather than left in place as prose.
 * Every occurrence goes, not just the last one — a prompt with the heading in the middle
 * would otherwise keep a stale copy that contradicts the real one.
 */
export function stripGuardrails(prompt: string): string {
  const lines = prompt.split('\n');
  const kept: string[] = [];
  let inside = false;

  for (const line of lines) {
    if (isGuardrailHeading(line)) {
      inside = true;
      continue;
    }
    // Any other top-level heading ends the block: the guardrails are last in Appendix B,
    // but a hand-edited prompt need not respect that.
    if (inside && /^##\s+\S/.test(line)) inside = false;
    if (!inside) kept.push(line);
  }

  return kept.join('\n').replace(/\n{3,}$/, '\n').trimEnd();
}

/**
 * The prompt as Retell runs it: the editable body, then the canonical block.
 *
 * Idempotent — `applyGuardrails(applyGuardrails(x)) === applyGuardrails(x)` — because it
 * strips before it appends.
 */
export function applyGuardrails(prompt: string, source?: string | readonly string[] | null): string {
  const body = stripGuardrails(prompt);
  return `${body}\n\n${guardrailBlock(source)}\n`;
}

/** True when the prompt ends with the canonical block. The §9.5 `guardrails_missing` rule. */
export function hasGuardrails(prompt: string, source?: string | readonly string[] | null): boolean {
  return normalise(prompt).includes(normalise(guardrailBlock(source)));
}

function isGuardrailHeading(line: string): boolean {
  return normaliseHeading(line) === normaliseHeading(GUARDRAIL_HEADING);
}

function normaliseHeading(line: string): string {
  return line.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalise(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

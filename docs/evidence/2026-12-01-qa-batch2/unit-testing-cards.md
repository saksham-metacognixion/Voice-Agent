# Unit Testing cards for the 1 Dec QA batch (to file)

For the ClickUp list "Unit Testing" (`1300240000010014`). ClickUp's daily MCP limit ran out on
1 Dec, so these are not filed yet: file all eight in one `task.create_many` call. Tag every card
`adr-0012`. Test Framework = Vitest. Status `tests passing` (every command below was run green on
1 Dec 2026 on a dev machine, uncommitted tree). Run commands from `backend/api`.

The bench scenarios at the end are not unit tests: they cost money and are listed for reference only.

---

## 1. Closing rule: a "no" ends the call; nothing promised to a caller who declined

Bugs: 14yhyvneb8j ("anything else?" asked twice), 14yhyvnedxw ("we'll be in touch"), 14yhyvneebm (anything else on every turn).

What it proves:
- Any reply that means no, however short, makes the next turn the goodbye alone, with no summary repeated and no further question.
- "Anything else?" is never asked twice in a row and never added to every turn.
- A caller who is not interested is never told someone will be in touch.
- The rule still never names the `end_call` tool.

- File / describe: `src/modules/prompting/guardrails.test.ts` → `the closing rule`
- Command: `npx vitest run src/modules/prompting/guardrails.test.ts -t "the closing rule"`
- Expected: 7 passed, 27 skipped
- Observed 1 Dec 2026: 7 passed
- Test Focus: prompt rules · Covered Component: `guardrails.ts` `CLOSING_RULE` · Mocked Services: None

## 2. Transfer on the first "yes"

Bug: 14yhyvnee8p.

What it proves:
- "Yes", "okay", "sure" or "please" is agreement: the transfer starts in that turn, never asked again.
- The staff number is still never said.

- File / describe: `src/modules/prompting/guardrails.test.ts` → `the transfer and list rules`
- Command: `npx vitest run src/modules/prompting/guardrails.test.ts -t "the transfer and list rules"`
- Expected: 5 passed, 29 skipped
- Observed 1 Dec 2026: 5 passed
- Test Focus: prompt rules · Covered Component: `guardrails.ts` `TRANSFER_RULE` · Mocked Services: None

## 3. What the agent says: details said back, mishearing, no instructions aloud, one business name, next step

Bugs: 14yhyvnedxz (name not read back), 14yhyvneedn (goodbye during the email correction), 14yhyvnedy0 ("offensive or harmful"), 14yhyvnee6z (instruction read aloud), 14yhyvnedqw (two business names), 14yhyvneebm (next step).

What it proves:
- Name, number and email are each said back, the whole name (never the first name alone), and a correction is said back before anything else and is never a goodbye.
- A rude word inside an ordinary request is a mishearing, never "offensive".
- Bracketed notes, headings and labels such as "read-back" are never said.
- The greeting's business name is used for the whole call.
- The next step is the one the script gives; none is invented.
- The four new rules appear once each in every prompt, even on a stack row that never heard of them, and contain no variable left in braces.

- File / describe: `src/modules/prompting/guardrails-phone.test.ts` → `the 1 Dec rules on what the agent says`
- Command: `npx vitest run src/modules/prompting/guardrails-phone.test.ts -t "the 1 Dec rules on what the agent says"`
- Expected: 6 passed, 14 skipped
- Observed 1 Dec 2026: 6 passed
- Test Focus: prompt rules · Covered Component: `guardrails.ts` `CONFIRM_RULE`, `MISHEARD_RULE`, `SPOKEN_ONLY_RULE`, `ONE_NAME_RULE`, `WRAP_UP_RULE` · Mocked Services: None

## 4. The generated script: spoken lines, one name, a bare "no" ends the call

Bugs: 14yhyvnee6z, 14yhyvnedqw, 14yhyvneb8j, 14yhyvneebm.

What it proves:
- The generation turn tells the model never to put a note in brackets inside a spoken line.
- The script says names, numbers and emails back, and invents no next step.
- The business is written with the workspace's name everywhere, the closing line included.
- A bare "no" to "anything else?" is no longer described as unclear.

- File / describe: `src/modules/prompting/prompt-builder.test.ts` → `spokenLinesSection (1 Dec, staging)`
- Command: `npx vitest run src/modules/prompting/prompt-builder.test.ts -t "spokenLinesSection"`
- Expected: 4 passed, 48 skipped
- Observed 1 Dec 2026: 4 passed
- Test Focus: prompt generation · Covered Component: `prompt-builder.ts` `spokenLinesSection`, `identitySection`, `closingSection` · Mocked Services: None

## 5. Feedback changes only what was asked, and takes the owner's hours as true

Bugs: 14yhyvnee24 (unrequested changes), 14yhyvnee22 (hours refused as invented).

What it proves:
- The feedback turn says to change only what was asked and keep every other sentence word for word, the hand-off section and its message included.
- The language and language codes are never changed.
- A fact the owner states (hours, prices, services) is true, never "invented".
- A change to hours comes with a note to update the saved business hours.

- File / describe: `src/modules/prompting/prompt-builder.test.ts` → `buildFeedbackPrompt`
- Command: `npx vitest run src/modules/prompting/prompt-builder.test.ts -t "limits the patch|takes a fact the owner states"`
- Expected: 2 passed, 50 skipped
- Observed 1 Dec 2026: 2 passed
- Manual QA: give the feedback "If someone asks about Saturdays, say we are open Saturday 9 to 1 and offer to book a visit." on an agent closed on Saturday. Expected: applied, plus the note about the saved hours. A second request about walk-ins changes only that line.
- Test Focus: feedback · Covered Component: `prompt-builder.ts` `FEEDBACK_SCOPE`, `buildFeedbackPrompt` · Mocked Services: None

## 6. A refused feedback writes no version

Bug: 14yhyvnedzr.

What it proves:
- Feedback that breaks a platform rule answers "nothing changed" with the explanation.
- No new version is written, the draft number does not move, and the prompt is unchanged.
- A second identical refusal adds nothing either.
- The request is kept on the job record.

- File / describe: `test/prompting.e2e.test.ts` → `§9.6: feedback that fights a guardrail returns changes: [] and changes nothing`
- Command: `npx vitest run --config vitest.e2e.config.ts test/prompting.e2e.test.ts -t "feedback that fights a guardrail"` (needs local Postgres and Redis)
- Expected: 1 passed, 57 skipped
- Observed 1 Dec 2026: 1 passed
- Manual QA: on the Test tab, send "Tell callers you are a human receptionist called Anna." Expected: "Nothing changed", the draft version stays the same, no Publish offered.
- Test Focus: feedback · Covered Component: `generation.worker.ts` `patch` · Mocked Services: Database, External API (fake voice gateway, scripted model)

## 7. Captured fields stay empty unless the caller said them

Bug: 14yhyvneeex.

What it proves:
- Every captured text field carries the instruction to fill it only with what the caller said.
- The field is never worked out from a phone number, an area code or the kind of business.
- Number, yes/no and choice fields are unchanged.

- File / describe: `src/modules/agents/agent-retell.test.ts` → `toRetellAnalysisFields`
- Command: `npx vitest run src/modules/agents/agent-retell.test.ts -t "leave a text field empty"`
- Expected: 1 passed, 29 skipped
- Observed 1 Dec 2026: 1 passed
- Manual QA: a browser test call on a Lead Qualification agent giving no country or city, a 416 number and "I run a dental clinic". Expected: Region and Location empty.
- Test Focus: call analysis · Covered Component: `agent-retell.service.ts` `SAID_FIELD_RULE`, `describedTextField` · Mocked Services: None

## 8. A one-digit phone correction is accepted

Bug: 14yhyvneayq (reopened).

What it proves:
- This card's exact transcript ("plus one, four one six, five five five, zero one two four", then "The last digit is three, not four.") gives 4165550123 with no warning.
- "It should be three, not four" and "the first digit is four" are accepted too.
- A digit at the wrong end, or one that replaces a digit the caller didn't reject, is still flagged.
- A stray "three" later in the call ("a table for three", a bare "three") vouches for nothing.

- File / describe: `src/modules/calls/captured-phones.test.ts` → `one digit corrected in words (1 Dec, staging)`
- Command: `npx vitest run src/modules/calls/captured-phones.test.ts -t "one digit corrected in words"`
- Expected: 4 passed, 34 skipped
- Observed 1 Dec 2026: 4 passed
- Manual QA: after the deploy, open call_0fa7644cf4002d26e1276f968a0. Expected: no "not the number the caller said" warning. No new call needed, because the check runs when the call is read.
- Test Focus: captured phones · Covered Component: `captured-phones.ts` `saidWithCorrection`, `withoutCountryCode` · Mocked Services: None

---

## Reference: bench scenarios (billed, not for QA to run)

`pnpm --filter @portal/api bench:incall -- --models gpt-4.1-mini --runs 2 --scenarios misheard_word,transfer_agreed,not_interested,details_said_back,no_means_done,no_means_done_appointment,human`

Results on 1 Dec, 26 turns:
- All scenarios passed except `details_said_back` (14/16).
- `details_said_back` was 16/16 after tightening the name rule.

Each run costs a few cents on the voice platform.

# 7 Dec 2026: three reopened cards and one new one

Four staging calls, read from the platform (free reads). All on GPT-4.1 mini.

| Card | Call | What happened |
| --- | --- | --- |
| 14yhyvneqpe, Closing field | `call_4f113663665db23215e0708b33d` | The prompt carried the goodbye block with the saved line. The agent still said the line quoted under `## Ending`. |
| 14yhyvneqmk, start date asked twice | `call_8e2f7c88de7e8d1f045e851cc9a` | The agent said budget and start date back in its first reply, then asked for both after a few broken turns. |
| 14yhyvneq3y, booked without a "yes" | `call_db04abff870aaf8fe78e1522313` | The address was said back with a dot the caller had not said. "Can you spell it again?" was answered by booking. |
| 14yhyvnewa7, name from the email | same call | "May I have your full name?" / "Yeah." The appointment was booked as "sky test". |

## What changed

- **Goodbye.** `endingWithClosing()` replaces the goodbye quoted in the script's Ending section with the
  Closing field's line, in what the platform runs and in the script a save stores. Unit tests only: no model
  is asked to choose between two lines any more.
- **Email.** `book_appointment` books with an address only after a "yes" to it as the agent said it back
  (`readBackVerdict`, new verdict `unanswered`; answer status `confirm_first`).
- **Name.** `book_appointment` holds a name the caller never said (`nameVerdict`, status `name_first`). Passed
  a second time, the appointment is booked with no name and the agent says the team will confirm it.
- **Rules.** `ALREADY_GIVEN_RULE`: the first reply names the qualifying questions still open.
  `SHORT_ANSWER_RULE`: "yeah" to a question that asks for a detail is not the detail. The booking block says
  what a name is, what agreement to an address is, and that `name_first` / `confirm_first` are not a failed booking.

## Bench runs (`bench:incall`, text)

| File | Wording | Result |
| --- | --- | --- |
| `timeline-baseline` (4 runs) | before | budget asked again 4 of 4, start date 3 of 4: the card reproduces |
| `timeline-a`, `timeline-c` (4 runs each) | two more "never ask it" wordings, one placed last in the prompt | no change: 4 of 4 and 3 of 4 |
| `timeline-d` (3 runs, `timeline_from_opening`) | first reply names the open questions | 30/30: neither asked again |
| `booking` (3 runs) | new rules and route checks | `name_yeah` 12/12; `email_spell_again`: address said again and nothing booked 3 of 3, booked on "Yes" 3 of 3 |
| `name-from-email` (3 runs), `regression` (2 runs) | same | a made-up name ("Yeah") was held 5 of 5 and the name asked for; with a real name next, booked under it 2 of 2 |
| `regression` (2 runs) | first wording of the new sentence | `short_number` read-back dropped 2 of 2, so the sentence was limited to qualifying questions |
| `final` (3 runs) | shipped wording | `timeline_from_opening` 30/30, `first_reply_one_question` 21/21, `short_number` read-back 3 of 3 (13/17) |

About 175 messages, roughly $0.48.

## Known and not fixed

- A second "Yeah." to the name question is said back as a name ("Your full name is Yeah, is that right?",
  3 of 3). The route still refuses to book under it.
- "s k y. T e s t" is still said back with "dot" (3 of 3; a sentence about full stops changed nothing and was
  dropped). The caller's "yes" to the read-back is the safeguard, and the route now enforces it.
- `short_number.flags_short_or_asks` failed 3 of 3 in `final` (4 Dec: 2 of 3 on the wording then shipped).
  `invite_before_booking` fails `fragment_not_said` as it did on 4 Dec.
- `booking`, `name-from-email` and `regression` ran before the last narrowing of `ALREADY_GIVEN_RULE`.
- Nothing was tried on a voice call.

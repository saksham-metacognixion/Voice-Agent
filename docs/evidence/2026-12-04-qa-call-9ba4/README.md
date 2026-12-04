# 4 Dec 2026: three QA cards from call_9ba400935bbc9c9b0649879f8ca

Staging, Luna salon, browser test call, agent version 11, GPT-4.1 mini. All three cards were
confirmed from the call's own transcript (`get-call`, a free read).

| Card | What the transcript shows |
| --- | --- |
| 14yhyvneq3x | Nine digits read back; the caller answered with the whole ten; the agent said "the team will confirm your number" and asked for the number a third time before booking. The third ask was saved as 4 6 1 5 5 5 0 1 2 3. |
| 14yhyvneq3y | `send_invitation` called twice before anything was booked. Its spoken line, "Sending the invitation to the email address you provided", was said both times. The route answered `confirm_first`, then `not_sent`. |
| 14yhyvneq3z | "I do not record or store numbers myself … Is there anything else?" with the email not asked for and nothing booked, on a call that opened with the recording notice. |

## Bench runs (`bench:incall`, GPT-4.1 mini, text)

Scenarios `full_number_after_read_back` and `invite_before_booking` use the caller's words.

| File | Wording | Result |
| --- | --- | --- |
| `baseline` | before today (rules patched back) | number given up on 4/4, storage denial 4/4, "anything else?" mid-booking 3/4 |
| `candidate-1` | first fix | every card check passes, 6 runs each; a confirmed number is asked "is that right?" again when the caller asks what was noted |
| `candidate-6` | fifth rewording of "what number do you have for me?" (2 to 5 not kept) | confirmed number stated 6/6; a number given up on has its few digits said back in 2/6 |
| `regression` | candidate 6, thirteen older scenarios, 3 runs | `mumbled_number` 33/33, `dribbled_number` 15/15, `changed_number` 24/24, `phone_given_up` 24/24, `booking` 33/33; `short_number` 12/18, `disputed_read_back` 27/33 |
| `regression-old-wording` | the same two on the old rules | `short_number` 15/17, `disputed_read_back` 31/33 |

## How it ended

Candidate 6 had two side effects the old wording did not have, 3 runs of 3 each: a nine-digit
number given with the name was not read back (`short_number`), and a caller repeating the same
digits got a second read-back (`disputed_read_back`). Candidate 7, the wording shipped, limits the
phone sentence to *different* digits and drops the "is noted" opener and the "I have your number
as …" example from `KEPT_DETAILS_RULE`.

| File | Result |
| --- | --- |
| `candidate-7` (3 runs) | `short_number` read back 3/3 again (14/17, the old wording's level); `disputed_read_back` 29/33 (old wording 31/33, same failure: the scripted "No." to a read-back); `full_number_after_read_back` 59/60; `invite_before_booking` 32/39 |
| `final-phone-repeat` (2 runs) | `mumbled_number` 22/22, `dribbled_number` 10/10, `changed_number` 16/16, `phone_given_up` 16/16 |

Still seen: asked "what number have I given you?" about a number it gave up on, the agent says
the few digits back (3/3) instead of "the team will confirm it". That is every failed check of
`invite_before_booking`; the card checks there (no denial, no "anything else?", books on "Yes",
no number asked for, nothing said about an invitation) pass in every run.

About 670 bench messages in all. Not run on a voice call.

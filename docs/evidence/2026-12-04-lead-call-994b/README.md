# 4 Dec 2026: three QA cards from two Lead Qualification calls

Staging, "New agent qa", browser test calls `call_994b671c40fccd56ce920002369` and
`call_75eb6d6ddb17007b89bc50e30b5`, GPT-4.1 mini. All three were confirmed from the calls' own
transcripts and the agent's published settings (free reads).

| Card | What the calls show | Fix |
| --- | --- | --- |
| 14yhyvneqmk | "want to start next month" in the first sentence; "When do you plan to start…?" after the budget | `ALREADY_GIVEN_RULE` (fixed), and `ONE_QUESTION_RULE` no longer says "in order" without "leave out each one already answered" |
| 14yhyvneqpe | Greeting "Priya from Oraly", goodbye "Thanks so much for calling Spice Garden Restaurant": the Closing field was saved and sent nowhere | `closingBlock()` in `runtimePrompt`; `scriptWithClosing()` on save |
| 14yhyvneqmm | "Wants demo: Yes" from the agent's own "arrange a demo" | `CALLER_SAID_RULE` on every yes/no analysis field |

## Bench runs (`bench:incall`, GPT-4.1 mini, text)

`timeline_given_first` is the card's steps, `timeline_given_misheard` the call as it was
transcribed, `closing_field_changed` a script whose Ending names another business.

| File | Wording | Result |
| --- | --- | --- |
| `baseline-timeline`, `baseline-closing` | before today | timeline asked again 4/4; old goodbye said 2/2 |
| `candidate-1` | first rule, first block | timeline asked again 6/6; old goodbye 1/3 |
| `candidate-2` | "in order, and leave out…", block says the script's line is out of date | goodbye right 2/2; clean call 1/2, misheard 0/2 |
| `candidate-3` | first reply says the details back | clean call 2/2; misheard 0/2 |
| `candidate-4` | plus "a correction changes only that one thing" (not kept) | misheard 0/3 |
| `regression` | candidate 3 | `booking` 22/22, `one_at_a_time` 8/8, `timeline_not_given` 2/2 (the timeline is still asked when it was not given), `closing_field_changed` 12/12; `unclear_answer` 4/8, `service_kept` 12/16 |
| `regression-old-wording` | before today | `unclear_answer` 6/8, `service_kept` 14/16 |
| `candidate-5` | shipped: the say-back limited to the first reply | clean call 2/2; `unclear_answer` 4/8 |

## What is and is not fixed

- The goodbye: the saved line in 5 of 5 runs since candidate 2.
- The timeline, heard cleanly: not asked again in 4 of 4 runs (candidates 3 and 5), against 4 of 4
  asked before.
- The timeline on the call as transcribed (the caller corrects "AI conference" two turns later):
  still asked, every run, with every wording tried.
- Side effect, `unclear_answer`: the agent took "It's your client" as "existing client" without
  asking again before today as well (`asks_again` fails 2/2 on both wordings); with the new rule it
  also says so aloud ("thank you for confirming you are an existing client"), 2/2. The caller's
  correction in the next turn is taken in every run.
- `CALLER_SAID_RULE` is the platform's post-call analysis and cannot be benched: unmeasured.

About 215 bench messages. Nothing was tried on a voice call.

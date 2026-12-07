# 7 Dec 2026: "asks for five things at once", reopened 4 Dec

Card 14yhyvnedj3. QA's 4 Dec comment: one of four Lead Qualification calls (staging, "New agent qa",
`call_a48b73f375d7aa8d872d63436ce`) asked two questions in one reply. The call's transcript (a free
read), turn for turn:

> **Caller:** Hi. I want to buy your voice agent for my business. / My budget is approved, and I want to start next month.
> **Agent:** Thank you for sharing your budget is approved and your timeline is next month. Could you please
> tell me more about your specific business need for the voice agent? Also, who will be the decision-maker
> for this purchase?

It is the first reply after an opening that gave two of the four qualifying answers: `ALREADY_GIVEN_RULE`
skips them, and the agent then asked the next two at once. Staging ran today's wording of both rules
(checked against the agent's published prompt).

## Bench runs (`bench:incall`, GPT-4.1 mini, text)

New scenario `first_reply_one_question` is that call's opening. Two-question replies were counted over
every agent reply of each transcript file (a reply with two or more `?`).

| File | Wording | Two-question replies | Checks |
| --- | --- | --- | --- |
| `baseline`, `baseline-x10` | today | 0 in 13 runs of the call's opening | all pass |
| `baseline-readback` | today | 1 in 48 ("…is that right? What day…?") | `short_number` 17/18, `disputed_read_back` 28/33, `one_at_a_time` 12/12 |
| `candidate-1` | "a reply holds one question at most…", first reply "ask one question" | 3 in 84 | `short_number` 13/18: the read-back of a number given in the first sentence dropped 2/3 |
| `candidate-2`, `candidate-2b` | "a say-back question is the last thing in the reply", first reply "the next one thing… nothing more" | 1 in 89 | `short_number` 28/35, the same dropped read-back; `disputed_read_back` 32/33 |

About 277 bench messages, roughly $0.75 at the 30 Nov per-message rate.

## What this shows

- The card's case does not reproduce on the bench: 0 in 13 runs of the call's own words on today's wording.
  On staging it was 1 call in 4. No wording can be shown to fix it here.
- Both candidates made the agent skip reading back a phone number the caller gave in their first sentence
  and ask a different question instead. That is worse than an extra question, so **neither shipped**;
  `guardrails.ts` is unchanged.
- Both candidates carried a change to `ALREADY_GIVEN_RULE`'s first reply, the most likely cause: the model
  treats the number as "already had". The read-back sentence alone ("a say-back question ends the reply")
  was not tried on its own.

## Not done

- A third candidate with only the read-back sentence (about 60 messages).
- Nothing was tried on a voice call.

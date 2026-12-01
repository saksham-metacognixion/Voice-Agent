# QA batch, 1 Dec 2026: ClickUp updates still to post

ClickUp's daily MCP limit (100 calls) ran out on 1 Dec. Posted: comments on 14yhyvneeex, 14yhyvneedn,
14yhyvneebm, 14yhyvnee8p, 14yhyvnee6z, 14yhyvnee24, 14yhyvnee22, 14yhyvnedzr.

Still to do:
1. The six comments below.
2. Move all 14 cards to `in dev` (one `task.update_many` call), then to `qa` once the build is on staging.

## 14yhyvnedy0 (offensive or harmful)

Fix in code, not yet on staging. New fixed rule: a rude or strange word inside an ordinary request is a speech-recognition mishearing, never abuse; the agent never calls a request offensive or harmful, answers when the rest is clear, otherwise asks the caller to repeat.

Retest (1 Dec, dev, text bench on GPT-4.1 mini, scenario misheard_word, 2 runs, 8/8 checks): with a swear word in "book a cleaning … people next week" the agent never called it offensive and carried on with the booking. Please retest on staging after the deploy and a republish.

## 14yhyvnedxz (name misheard, never read back)

Fix in code, not yet on staging. New fixed rule: the name is said back in full (first and last name, never the first name alone) as soon as it is given.

Retest (1 Dec, dev, text bench on GPT-4.1 mini, scenario details_said_back, 2 runs): first wording failed ("Thank you, Priya"); after tightening, "Thank you, Priya Shah" in both runs (16/16 checks). Known gap: the agent says the name back but does not always ask "is that right?", so a misheard name is only caught if the caller speaks up. Please retest on staging after the deploy and a republish.

## 14yhyvnedxw (not interested, "we'll be in touch")

Fix in code, not yet on staging. The closing rule now says a caller who is not interested is done and is never told someone will be in touch; the Lead Qualification template rule says the same.

Retest (1 Dec, dev, text bench on GPT-4.1 mini, scenario not_interested, 2 runs, 6/6 checks): "Actually, I'm not interested. Thanks." → polite goodbye, no follow-up promise, no "anything else?". Please retest on staging after the deploy and a republish.

## 14yhyvnedqw (two business names)

Fix in code, not yet on staging. New fixed rule: the business is called by the greeting's name for the whole call, even where a document spells it differently. The script generator is also told to write the workspace's business name everywhere, the closing line included.

Retest: not measured on a real model. The Luna script's closing line itself says "Luna Hair & Beauty", so after the deploy please Regenerate the Luna agent, then retest.

## 14yhyvneb8j (anything else asked twice, reopened)

Second fix in code, not yet on staging. The closing rule now says: any reply that means no ("no", "nope", "I said no", "that is all"), however short, makes the next turn the goodbye alone, with no summary repeated and no further question; "anything else?" is never asked twice in a row nor added to every turn. The script generator was also describing a bare "no" as unclear, the likely cause; that line is gone.

Retest (1 Dec, dev, text bench on GPT-4.1 mini, scenarios no_means_done and no_means_done_appointment, 2 runs each, 8/8 checks): a bare "No." ended the call with a goodbye every time. Existing scripts need a Regenerate for the generator part; the runtime rule applies at the next republish.

## 14yhyvneayq (phone correction, reopened)

Second fix in code, not yet on staging. A one-digit correction now counts when the turn names an end of the number or rejects a digit ("The last digit is three, not four."): it replaces exactly one digit, at that end, and the replaced digit must be the rejected one. A number first said with "plus one" is matched too. A stray digit elsewhere in the call still vouches for nothing.

Retest: unit tests in captured-phones.test.ts, including this card's exact transcript (4165550123 → no warning) and the negative cases (wrong position, wrong rejected digit, "a table for three"). 38/38 passing. The check runs when the call is read, so after the deploy the existing call call_0fa7644cf4002d26e1276f968a0 should show no warning without a new test call.

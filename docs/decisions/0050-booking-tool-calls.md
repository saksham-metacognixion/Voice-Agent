# 0050 — Booking during a call: what the voice platform does with a tool of ours (27 Nov 2026)

## Problem
Google Calendar booking (ClickUp "Google Calendar integration: direct booking during a call") needs
the agent to ask our backend two things in the middle of a conversation: which times are free, and
to book one. The plan put 6 working days on it, "up to 8 if the in-call booking flow needs rework
after the initial technical check". This is that check.

Nothing we had could answer it. `bench:incall` runs the production prompt through the playground,
which mocks every tool. The docs page describes a `custom` tool but not what arrives, what the model
is told when we are slow or fail, or whether a retry can be told from a second booking.

## How it was checked
`pnpm --filter @portal/api spike:tools --url <tunnel>` (`backend/api/scripts/tool-call-spike.ts`)
serves two tools, `check_availability` and `book_appointment`, from a local port behind a tunnel,
creates a throwaway `dev-spike-tools` agent on gpt-4.1-mini (the Standard stack's model, ADR 0037)
and drives nine scripted conversations through the platform's chat API. A chat runs the same
response engine as a call and really posts to the tool's URL. Every request is recorded with its
headers, raw body and whether the signature verified.

`--voice` repeats the booking on one real web call, joined from headless Chrome with a muted fake
microphone (`scripts/tool-call-spike-join.mjs`). The call lasted 24 s, made both tool requests and
ended `agent_hangup`.

Evidence: `docs/evidence/2026-11-27-booking-tool-check/` (`chat-run.json`,
`chat-run.repeat_yes+retry_timeout.json`, `voice-run.json`, `voice-browser.json`). Join tokens and
ICE servers are redacted in those files. 26 tool requests in all; the signature verified on every one.

## Findings

**The request**

1. A `custom` tool is an HTTPS `POST` from the platform's servers, `content-type: application/json`,
   body `{call, name, args}`. In a chat the first key is `chat` instead of `call`; nothing else
   differs.
2. `x-retell-signature` is on every request and verifies with the check we already have,
   `RetellGateway.verifyWebhookSignature` over the raw body (the API key, as for webhooks).
3. `call` carries `call_id`, `agent_id`, `agent_version`, the `metadata` we minted the call with
   (`tenant_id`, `agent_id`, `version_no`, `tier`, `test`) and `retell_llm_dynamic_variables`.
4. `args` is what the model produced, minus `execution_message`. That field is the line the agent
   says while the tool runs; the platform adds it to the tool's schema itself and keeps it out of
   the request.
5. The invocation's own `tool_call_id` is not a field of the envelope. It is the last
   `tool_call_invocation` entry of `call.transcript_with_tool_calls` (`chat.message_with_tool_calls`
   in a chat), and it was there in every enveloped request.
6. `{{variables}}` are substituted in a tool's `headers` and `query_params`.
7. `args_at_root: true` posts the arguments alone (85 bytes). No call id, no metadata, no
   transcript. Still signed.
8. The envelope holds the whole transcript so far (3 KB at the second turn, growing with the call)
   and, on a web call, the call's `access_token`, `transport`, `gateway_ip` and `ice_servers`: the
   credential to join that call.

**Slow, failed and missing answers**

9. An answer inside `timeout_ms` is used however slow. A 4 s answer under an 8 s timeout was read
   back as confirmed. On the web call the platform added 0.57 s and 0.62 s to our own 1.5 s and
   3.5 s (tunnel included).
10. On the web call the agent said its "Booking appointment for Dana Lee…" line while the tool ran,
    and the word "confirmed" came only after the result arrived (result at 13.5 s, the sentence
    after it).
11. Past `timeout_ms` the model is handed the text `Axios Error: error code: ECONNABORTED, error
    message: timeout of 2000ms exceeded` as the tool's result. With one prompt sentence telling it
    what to do, it said the appointment was not confirmed and that the clinic would follow up by
    email. Our handler was still running: it answered at 7 s into a closed socket. In production
    that is an event created after the caller was told there is none.
12. On HTTP 500 the model is handed the status and **our response body word for word**
    (`response data: ["{\"error\":\"calendar_unavailable\"}"]`). It said "not confirmed". One turn
    later it told the caller "the system shows no availability at 15:00", which nothing had said.
13. On HTTP 200 with `{status: "not_confirmed", reason: "slot_taken", say, alternatives}` the agent
    said the time was just taken and offered the two alternatives. This was the best-behaved failure.

**Retries and repeats**

14. `max_retry: 2` against 500, 500, 200 sent three requests about a second apart. The bodies were
    byte-identical and the signature header was the same, so all three carried the same
    `tool_call_id`. The model saw only the final answer.
15. **A timeout is retried too, while our first attempt is still running.** With `timeout_ms: 2000`,
    `max_retry: 2` and a first answer taking 6 s, the second request arrived 2.3 s after the first,
    identical to it.
16. With `max_retry: 0` nothing is re-sent. But after a failed booking, the caller's next "please
    book it" made the model call `book_appointment` again, with a **new** `tool_call_id`.
17. After a confirmed booking the caller asked for it twice more ("did that go through? please book
    it", "book it again just to be safe"). The model did not call the tool again. One run, one
    model: evidence that the prompt helps, not a guarantee.

**After the call**

18. `get-call` answers `tool_calls[]` (`name`, `tool_call_id`, `success`, `latency_ms`,
    `start_time_sec`) and the transcript with invocations and results in place. That is the material
    for the planned check "the agent said confirmed and no booking exists".

## Decision

1. **Booking tools are `custom` tools of the agent, built in the gateway.** `bookingTools()` sits
   beside `transferCallTools()` and is added to `general_tools` by `llmSpec` when the agent has
   booking on. Only `RetellGateway` knows the tool shape. The LLM is versioned with the agent
   (ADR 0003 §7), so switching booking on or off reaches a live agent at a publish, as a knowledge
   base does (ADR 0024).
2. **One route, under `/webhooks/retell/`**, so the raw-body parser and the signature check are the
   ones webhooks use. No JWT. A request that does not verify is `401` and does nothing.
3. **The envelope stays.** `args_at_root` is never set: without the envelope there is no call to
   attribute the booking to. The workspace is resolved as the lifecycle handlers do it: the
   call's `metadata.tenant_id`, else the platform agent (ADR 0011 §2).
4. **Two idempotency keys, because there are two kinds of repeat.**
   - `tool_call_id` covers the platform's own retry (findings 14, 15). The first request claims it;
     a repeat that arrives while the first is running waits for that result and returns it, and a
     repeat after it returns the stored result. It never starts a second attempt.
   - `(call_id, calendar, slot start)` covers the model asking again (finding 16). A second
     `book_appointment` for a slot this call already holds answers with the existing booking.
   A request whose `tool_call_id` cannot be read is refused as `not_confirmed`; it is never booked
   without a key.
5. **We answer before the platform gives up.** `timeout_ms` is set on every tool, never left to the
   default, and our handler has its own deadline 1.5 s short of it. Past the deadline we answer
   `not_confirmed` ourselves, in our words. Proposed values: 5 s for `check_availability`, 8 s for
   `book_appointment`. `max_retry` is 1 for the read and 0 for the booking; decision 4 makes a
   retry harmless, it is off for the booking because it only delays the "not confirmed" sentence.
6. **An insert that lands after our deadline is kept, and the follow-up email tells the truth.**
   The booking row goes `pending → confirmed | failed`, written by whoever finishes the calendar
   call, not by the HTTP answer. The caller heard "not confirmed"; if the event was created anyway,
   the follow-up email says it is confirmed. Deleting it instead would turn a slow answer into a
   lost appointment. This follows the task's "the dashboard shows the booking status from our
   backend, not what the agent said".
7. **Every answer the model can read is HTTP 200 with a status of ours**: `{status: "confirmed" |
   "not_confirmed", say?, alternatives?}`. A refusal the caller should hear about (slot taken,
   outside booking hours, calendar disconnected) is a `not_confirmed` with a sentence in `say`.
   No error text, provider name, stack or id of ours goes in a body, since finding 12 shows the
   model reads all of it and may repeat it. Google is never named to the model.
8. **A fixed booking rule in the prompt**, in code beside `CLOSING_RULE` (ADR 0012): say an
   appointment is confirmed only when `book_appointment` returned `confirmed`; on anything else, an
   error or no answer, say it is not confirmed and that the business will follow up; never give a
   reason the tool did not give; never book a time `check_availability` did not return. Appended
   only for an agent with booking on.
9. **The request body is never stored or logged whole** (finding 8). The handler keeps the call id,
   the tool-call id, the tool name, the validated arguments, the outcome and the latency. The
   caller's email in `args` is personal data and follows the booking row's retention, not the logs'.
10. **The spike is the regression check.** `bench:incall` cannot see a tool call. A change to the
    booking rule or the tool descriptions is judged by `spike:tools` against the real route before
    it ships; the scenario list in the script is the bar.

## Estimate
**The 6 working days stand. The 8-day case is not needed.**

The risk the extra two days covered was that the platform's tool calls would force a different
in-call design: a call that cannot wait for us, a request we cannot authenticate or attribute, or a
retry we cannot tell from a second booking. None of the three is true (findings 2, 3, 9, 14).

What the check added is inside subtasks that already exist:

| Added by this check | Lands in | Effect on hours |
| --- | --- | --- |
| The route, signature, envelope parsing, `bookingTools()` | Connect availability and booking actions (6 h) | none, this is the subtask |
| `tool_call_id` claim with in-flight wait; `(call, slot)` key | Double-booking protection and booking records (4 h) | tighter, no slack left |
| Our own deadline, the late insert, the truthful email | Confirmation handling and failure follow-up emails (4 h) | tighter, no slack left |
| The fixed booking rule and the spike as its check | Testing, test calls and documentation (6 h) | the harness is already written |

The 1.4 days of review and rework in the 6 are untouched. Google verification is outside the
estimate, as before.

## Not checked
- A phone call. The web call and the chat run the same response engine; telephony was not rung.
- Whether the `call_ended` / `call_analyzed` webhook carries `tool_calls`, or only `get-call` does.
  The post-call check should read whichever the stored event has and fall back to `get-call`.
- The Premium stack's model and Arabic or French conversations. One model, English only.
- What `timeout_ms` defaults to. Decision 5 makes it irrelevant.
- Two tools requested in one model turn.

## Consequences
- The API gains its first route that the platform calls *during* a call and waits on. It needs the
  same care as §13.9: no network call inside `withWorkspace`, and a bounded await on Google.
- A booking can exist that the caller was told was not confirmed (decision 6). The follow-up email
  is what closes that gap, so it is not optional for v1.
- The agent's sentence is still the model's. Findings 12 and 17 are one run each; the post-call
  check stays in scope.

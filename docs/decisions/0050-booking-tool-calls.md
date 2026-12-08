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

## Built, 1 Dec 2026

ClickUp "Connect availability and booking actions to the voice agent". Decisions 1 to 9 as written,
with these particulars.

- **The switch** is `agentSettings.booking_enabled` (default off), set through
  `PATCH /agents/:id/draft` and carried by the version like the voice. It reaches the platform as
  `LlmSpec.booking`, at the draft sync and at a publish, so a live agent gains or loses booking at
  its next publish. No plan gate. The portal toggle is the "Portal screens" subtask.
- **Two routes, not one** (decision 2 said one): `POST /webhooks/retell/tools/check_availability`
  and `/book_appointment`, `BookingToolsController` in the `booking` module. The path names the
  tool, so a tool can only reach its own handler.
- **The tools** are `bookingTools()` in the gateway: `timeout_ms` 5 s and 8 s
  (`BOOKING_TOOL_TIMEOUT_MS` in `@portal/schemas`), `max_retry` 1 and 0. The route's own deadline
  is `BOOKING_TOOL_MARGIN_MS` (1.5 s) short of each, passed to `BookingService.book()` as
  `answerBy`.
- **Arguments are the business's wall clock**: `date` (`YYYY-MM-DD`) and `time` (`HH:MM`), turned
  into an instant by `zonedInstant` in the workspace zone. The model never converts a zone.
  `email` is optional (no email, no invitation); the phone defaults to the call's own
  `caller_number` variable.
- **Answers**: `checkAvailabilityAnswer` (`ok` / `unavailable`, up to 30 `times`) and
  `bookAppointmentAnswer` (`confirmed` / `not_confirmed`), each with a `say` sentence that tells
  the model what to do next. `alternatives` (decision 7) is not sent: after `slot_taken` the model
  is told to check availability again, which costs no second calendar request inside the deadline.
- **The rules** are `bookingBlock()` (`modules/prompting/booking-rules.ts`), a `## Appointments
  (fixed)` block appended by `runtimePrompt` before the platform rules, never stored.
- **The workspace** is the call's `metadata.tenant_id`, else the agent whose `retell_agent_id` the
  request names. A request with neither is answered `not_confirmed`.

Left for later subtasks:

- The tools are sent whenever the version has booking on, whether or not a calendar is connected
  and settings are saved. Not set up, both tools answer "cannot be booked on this call" and the
  agent offers to take a message. Refusing the switch until booking is set up belongs with the
  portal toggle.
- ~~The generated script is not told booking exists; the fixed block says its steps replace a
  "take a message" step for appointment requests. Whether the generation turn should know is a
  question for the first real calls.~~ Answered 2 Dec, see the addendum below.
- `spike:tools` still serves its own stand-in routes with the spike's argument names. Pointing
  it at the real routes (decision 10) is in "Testing, test calls and documentation".
- ~~No real call has been placed against these routes yet.~~ Done the same day, see "Checked against the platform" below.

Checked: `test/d25-booking.e2e.test.ts` (55, 8 of them the tool routes: free times, a booking with
the caller's number and an invitation, the platform's retry and the model asking again, a taken
time, no tool call id, unreadable arguments, the agent fallback, not set up, calendar down, a bad
signature), `test/agent-settings.e2e.test.ts` (the switch at two publishes),
`retell.booking-tools.test.ts`, `booking-rules.test.ts`, `shared/schemas/src/booking.test.ts`.

## Built, 1 Dec 2026: after the call

ClickUp "Confirmation handling and failure follow-up emails". The parent's open decision 4 was
answered by Saksham on 1 Dec, in two steps. First: the business only (owners and admins).
Later the same day: **the caller is written to as well when a booking was not confirmed and they
gave an address**, and a confirmed booking stays the calendar's own invitation, with no second
message of ours. Email only, no SMS (decision 5, as recommended).

- **One job per ended call**: `booking-follow-up` on the `calls` queue (`bkf-<call_id>`), queued
  by `call_ended` and delayed 150 s, past the two minutes an attempt may still be on its way to
  the calendar. `BookingFollowUpService.run` skips a call with no booking attempt whose agent
  version did not have booking on.
- **It settles first**: `BookingService.settleCall` asks the calendar about each attempt of the
  call still `pending`, under the booking lock. Found = `confirmed` (reported as booked late);
  not found and old enough = `failed` / `abandoned`; no answer = left `pending`. This is the sweep
  ADR 0052 left open, for attempts made on a call.
- **What is followed up** (`followUpOf`, pure): an attempt that failed and was not made good by a
  booking confirmed later on the same call; a booking found in the calendar after the caller was
  told "not confirmed" (decision 6); an attempt the calendar could not answer for. One line per
  time, however often the agent asked.
- **One email per call and recipient** through the notifications outbox (`kind =
  booking_follow_up`, `dedupe_key = booking_follow_up:<call_id>:<user id>`), so a replayed
  `call_ended` or a second run sends nothing. One per call rather than per booking: two failed
  attempts on one call are one message. English, like the other operational emails.
- **The caller's email** (`callerFollowUpEmail`, `kind = booking_follow_up_caller`, `dedupe_key =
  booking_follow_up_caller:<call_id>`): one per call, to the address on the newest attempt that
  was not booked or could not be checked. It says the appointment asked for is not confirmed yet
  and that the business will be in touch, with no reason. Written in the main language of the
  agent version that took the call (French, Arabic, else English). Nothing is sent for a booking
  found in the calendar late (the invitation already went), for a call with no address, or for
  the agent's false claim alone. **The address was taken by voice and is not verified**: a
  misheard one reaches a stranger or bounces.
- **The check on the agent's words**: `claimsBooking` reads the agent's turns for "booked" or
  "confirmed" (English, French, Arabic) said as a fact; a negation, a condition or a future in
  the few words before it is no claim. A claim on a call with no `confirmed` and no `pending`
  booking sets `calls.booking_mismatch_at` (once) and is named in the email. It is a text match
  and can miss a claim or flag a harmless sentence; it is not billing.
- **The dashboard reads our records**: `callDetail.booking = {attempts, mismatch}`, null when
  nothing was booked or claimed. The D2 call drawer shows it as "Appointments".

Not done here: a bookings list screen, a sweep for `pending` rows of calls whose `call_ended`
never arrived (`call-recovery` stores the missing event, which queues this job), and the caller's
name, number and email kept in the `notifications` row's body, which the §17 purge does not cover.

Checked: `test/d25-booking.e2e.test.ts` (62, 7 of them the follow-up), `booking-follow-up.test.ts`
(29), `frontend/web/src/dashboard/booking-view.test.ts` (15), the three message catalogues. The
call drawer section has not been looked at in a browser.

## Checked against the platform, 1 Dec 2026

`pnpm --filter @portal/api verify:booking-tools` (`backend/api/scripts/booking-tools-verify.ts`,
dev only): an agent built from the production pieces (`bookingTools()` through
`RetellGateway.createLlm`, `runtimePrompt` with `bookingBlock()`, the Standard stack's model
gpt-4.1-mini) talking to the running local API through a tunnel, on the dev workspace's real
Google calendar. Everything it created was removed afterwards.

- **Text chat** (three caller turns): `check_availability` for the date asked returned the day's
  seven free times; the agent offered three of them as "9:00 AM, 10:10 AM, and 11:20 AM"; it
  read the day, time and name back and waited for a yes; `book_appointment` returned
  `confirmed`; one `confirmed` row at the agreed time, the event in the calendar, and the word
  "confirmed" only after the result. Platform cost 2 cents.
- **One voice web call** (`--voice`, joined by headless Chrome with a muted microphone, the
  agent told to book on its own first turn): 27 s, `agent_hangup`, both tools called, one
  `confirmed` row and its event, "confirmed" said after the result. Platform cost 4.8 cents.
- The bill has no line for a tool request: voice engine, voice, model, and a 1.1 cent
  `tell-1-text-testing` line.

Not checked: a person speaking (the email read-back, a caller changing their mind), an agent
with booking off on the real platform, a phone line, Arabic or French, and the Premium stack.
The voice agent is created directly, without our webhook URL, so the call wrote no `calls` row
and the after-call follow-up did not run on it.

## The switch in the portal, 1 Dec 2026

The first part of ClickUp "Portal screens for booking in English, Arabic and French".

- **D3 Settings has an "Appointments" card** with one switch, "Book appointments during calls".
  It writes `booking_enabled` on the draft with the tab's Save, and the card says it goes live
  at the next publish, like the settings above it.
- **Switching it on needs a workspace that can be booked.** `bookingReadiness()` in
  `@portal/schemas` names the first thing missing (no calendar connected, a reconnect needed, no
  calendar chosen, settings not saved). The portal shows that as a line with a link to Settings →
  Calendar and keeps the switch off; `PATCH /agents/:id/draft` with `booking_enabled: true`
  answers the matching `409` (`CALENDAR_NOT_CONNECTED`, `CALENDAR_RECONNECT_REQUIRED`,
  `CALENDAR_NOT_SELECTED`, `BOOKING_NOT_CONFIGURED`). This replaces "left for later" above.
- **Switching it off is never refused**, so a workspace that disconnected its calendar can still
  clear it. A calendar disconnected after a publish is still answered by the tools themselves.

Checked: `test/agent-settings.e2e.test.ts` (each refusal, then on, then off with the calendar
gone), `shared/schemas/src/booking.test.ts` (`bookingReadiness`), the three message catalogues,
and the card in a browser on the dev workspace (desktop width, light theme, a workspace that is
ready). Not looked at: the "not set up" line, dark theme, Arabic, French and phone width.

## Review fixes, 1 Dec 2026

Nine findings from a review of the tools and the follow-up, before any of it was deployed.

- **The worker imports `CalendarModule` and `BookingModule`.** Only the API did, so
  `booking-follow-up` had no handler where jobs run and every ended call would have left a
  failed job. `test/worker-module.e2e.test.ts` now resolves the handler from the worker's graph.
- **One tool call id, one time.** The id is read from the transcript, and two
  `book_appointment` invocations made in one turn are both in it. `toolCallFacts` takes the
  newest invocation made with the request's own arguments, else the newest. An id that already
  belongs to a row at another time is keyed with the time (`keyedByTime`), so the second
  request is its own attempt and its retry finds its own row. "Confirmed" carries the time the
  row holds.
- **"Booked late" is read from the rows** (`lateBookings`): confirmed and settled after the
  call ended, or settled by this run. A second run of the job, or a row another caller's
  booking settled inside the 150 s, still produces the email.
- **`settleCall` asks the calendar before it takes the lock**, about every row at once, and
  holds the lock for the writes. A live caller waits 4 s for that lock at most.
- **`claimsBooking` is narrower.** No claim: "already booked", "fully booked", "we're booked",
  "that time is booked" with no appointment named, a confirmed detail ("confirmed your email
  address"), and French without its accent ("je confirme votre numéro"). `to` alone no longer
  cancels a claim ("your appointment to see Dr. Lee is confirmed"). Still a heuristic, and
  still unmeasured against real transcripts.
- **A test call is settled and flagged, and nobody is emailed** (`outcome: test_call`).
- **The caller's number is kept only when it is a number**; a withheld caller ID arrives as a word.
- **`NAME_FIELD_RULE` is not appended to `first_name` / `last_name`**, which hold one part.

Checked: `test/d25-booking.e2e.test.ts` (66), the worker-module test, the unit tests of
`booking-follow-up`, `retell.booking-tools` and `agent-retell`. Not checked: any of it against
the voice platform or Google themselves (`verify:booking-tools` was not rerun), and whether the
platform really sends two invocations of one turn in one transcript: that part is from reading
the envelope, not from a recorded request.

## The appointments list, 1 Dec 2026

The second part of ClickUp "Portal screens for booking in English, Arabic and French".

- **`GET /booking/appointments?view=upcoming|all`** (any member, a §16 page, `appointmentItem`).
  `upcoming` is what is `confirmed` or still `pending` and has not ended, soonest first; `all` is
  every attempt, newest first, with a failure's reason. `call_id` is answered only when the
  workspace has that call on record, so the link never opens a call that is not there.
- **Settings → Calendar has an "Appointments" card** under the booking settings, the same
  `DataTable` (table from `sm`, cards below) and pager as the audit log. It is there rather than
  under Calls because everything about booking is already on that tab; that placement was
  Claude's choice and can move.
- The tab's notice no longer says the agent "does not book appointments yet": it says booking is
  switched on per agent, in the agent's Settings (`bookingSwitchNotice`).

Not done: opening an appointment's own page, cancelling or moving one from the portal (v1 is new
bookings only), and a filter by agent or date.

Checked: `test/d25-booking.e2e.test.ts` (68, 2 of them the list: order, the reason, the call
link, paging, ended appointments left out, workspaces apart). The card was looked at in a browser
with no appointments (the empty state). **A list with rows in it has not been looked at**, nor
Arabic, French, dark theme or phone width. On 1 Dec the portal's vitest could not start on this
dev box (a stray `node_modules` in the parent folder); the three catalogues were compared by a
script for the 34 keys added that day.

## Addendum, 2 Dec 2026 — the generator is told booking is on

The first real calls answered the open question. With booking on and published, Luna's
Appointment Request agent checked the calendar, found 11:00 free, and then followed its script:
"Collect two preferred days and times", "Never confirm a slot as booked — only the team confirms
it", "a person from the team will call back to confirm the slot" (`call_fb25f6bf427f83729a1d87c185b`,
`call_8cd72addaf25f9ce9afd13b7336`). A regenerate did not help: those lines are the appointment
template's, and the generator was never told.

- The generation and feedback turns get `bookingSection()` when the version's `booking_enabled`
  is on: the agent books, ask for one day and time, never write that the team confirms the slot,
  and warn the customer where the brief still says so. The booking steps themselves stay in the
  fixed block, never in the script.
- `templateWithBooking()` rewords the template's "two preferred times" step and drops its
  "team will call to confirm" step and its no-booking rules before the model sees them.
- The fixed block's first rule now names those script lines and says to ignore them for an
  appointment request, ask for one day and time, and call `check_availability` once per date,
  so an agent on a script written before booking books at its next publish, no regenerate.

Not yet run against a real model or call. A booking-on agent's script and brief can still
disagree (the brief's own "never confirm as booked" is the business's); the generator warns,
and no lint rule says so yet.

## Addendum, 2 Dec 2026 (later) — the tool answers carry what is said

With booking working on staging (`call_27423a2f70702867f65a2c97d6d`, a real event in the
calendar), four more cards came from the same calls: the agent read all fourteen free times in
one turn (`call_2b42bd4b18340192db09c6c86c6`) although the block said "two or three"; it said
"Thursday 2026-12-03" and "two o'clock PM"; and it followed "confirmed" with "Someone from the
team will text to confirm", then "anything else?" and the goodbye in one breath. The rules were
clear and the model did not follow them, so the answers now do the work:

- `check_availability` takes an optional `time` (the one the caller asked for; anything that is
  not `HH:MM` is no preference, never a refusal) and answers with **at most three times**
  (`BOOKING_TOOL_OFFER_TIMES`, `offerTimes()` in `@portal/schemas`): the asked-for time alone
  when it is free (`requested_free: true`), else the three closest, else three spread over the
  day. `more: true` says there are others; the agent asks for a time and checks again.
- Both answers carry the spoken forms in the call's language (`primary_language` from
  `callVariables()`): `day` ("Thursday, December 3"), `spoken_times` / `spoken_time` ("2 PM",
  "2:30 PM"; "14 h" in fr-CA). `date` and `times` stay `YYYY-MM-DD` / `HH:MM` for
  `book_appointment`, and the `say` sentence says they are not to be read aloud.
- The confirmed `say` says the booking needs no confirming by anyone and that "anything else?"
  ends the turn. `WRAP_UP_RULE`, `CLOSING_RULE` and the block say the same for every agent.
- `templateWithBooking()` also drops a "will confirm by text / SMS / phone / email" line, and
  `bookingSection()` names the closing line.

The answer shapes are server-side and reach every booking agent at the deploy; the new `time`
parameter and tool descriptions reach a live agent at its next publish. Not yet run against a
real model or call.

## Addendum, 3 Dec 2026 — the email is asked for before booking, and `send_invitation`

Staging, `call_dadb69200f74ca14720ecfb4708` (Luna salon, GPT-4.1 mini, stack v3), two cards:

- The agent went name, phone, book. The block's "ask for the caller's name, and for an email
  address" lost to the script's own steps, which name a phone number and no email. The booking
  carried no guest, so Google sent no invitation.
- Asked afterwards "will you send me an invitation by email?", the agent took an address, read
  it back, and asked "Is that correct?" three more times, each after "Yes." It had no tool that
  could use the address: only `book_appointment` put a guest on an event, and the block forbids
  a second call to it. Nothing was sent, and the caller had been told it would be.
- "Shall I book … for then?" / "Yes." was followed by "To confirm, you want to book … Is that
  correct?". That second question was the block's own "read back the day, the time and the name
  before you call book_appointment".

Decided:

- **`email` is a required argument of `book_appointment`.** An address, or an empty string for
  a caller who has none or will not give one (`blankAsAbsent` already reads that as "no
  guest"). The model has to answer for the email on every booking; the description says to
  ask first and never to pass an address the caller did not say.
- **The block gives the email its place in the order**: after the name and whatever else the
  script asks for (a phone number), before the booking, "even when your instructions do not
  mention one". It is read back once and the caller's yes is final.
- **An agreed time is not confirmed twice.** The read-back of the whole appointment before
  booking is gone: the caller agreeing to a time settles the day and time, and the name and the
  email are each confirmed as they are taken (`CONFIRM_RULE`). `bookingSection()` tells the
  generator not to write such a step.
- **A third tool, `send_invitation {email}`**, for an address given or corrected after the
  booking. `POST /webhooks/retell/tools/send_invitation` → `BookingToolsService.invite` →
  `BookingService.invite`: the newest `confirmed` booking of that call (never another call's),
  `GoogleCalendarGateway.inviteGuest` (a PATCH of the event's guest list and description with
  `sendUpdates=all`, so Google sends the invitation), then `bookings.caller_email`. The guest
  list is replaced, so a corrected address takes the first one's place. The address the row
  already holds is answered `sent` without asking Google, which makes the platform's one retry
  and the model asking again harmless; the time is not touched, so no lock is taken. Answers:
  `sent`, or `not_sent` with a sentence of ours (no appointment on this call yet → book first;
  an incomplete address → spell it again; the calendar did not answer or the event is gone →
  "still booked, the invitation could not be sent on this call, the team will send it").
- `CONFIRM_RULE` says where a read-back ends: the caller's yes settles the detail for the rest
  of the call.

A live agent gains the tool, the required argument and the new block at its next publish
(`agents:republish --apply`). The route is server-side and is there at the deploy. Tests:
`booking-rules.test.ts`, `retell.booking-tools.test.ts`, `guardrails-phone.test.ts`, and two
cases in `test/d25-booking.e2e.test.ts` (70). **Not yet run against a real model or call**: no
`bench:incall` scenario has the booking tools, so the proof is a staging call.

## Addendum, 3 Dec 2026 (later) — the event title names the business

The caller is a guest on the business's own event, so the invitation they receive carries the
title written for the business: "Appointment with Ria" was sent to Ria. `eventSummary()` now
writes `Appointment at <workspace name>: <caller name>`, which reads from both sides
(`BookingContext.businessName`). Events already in a calendar keep their title. The notes
(phone, email, what it is for, "Booked by phone through Oraly.") are unchanged: the guest
reads their own details there.

## Addendum, 3 Dec 2026 (later still) — English times are written "10 AM" in every locale

Staging, `call_0b257dd7eb0d7eacb95b8519688` (Luna salon, `en-IN`). `spokenTime()` formatted
with `Intl` in the agent's language, and `Intl` writes "10 am" for every English locale but
`en-US`; told to say the times exactly as written, the voice read "am" as the word.
English times are now written in code ("10 AM", "4:30 PM"), capitals always; other languages
keep `Intl`. `spokenDay()` is unchanged: "Tuesday, 8 December" is how en-IN says a date.
Server-side, so it holds from the deploy with no republish.

## Addendum, 3 Dec 2026 (retest) — an address is sent to only once it was said back

Staging retest after the 08:55 UTC deploy, `call_2f71086a2d9ac3d2134b70ff14c` and
`call_4b9455dc5722e4c8debd1751e73` (Luna salon). Asking for the email before booking held. An
address given after the booking did not:

- The caller said "SkyTest. Four one one at g mail dot com." The agent said back "S k y T e s t
  at g m a i l dot com" (no digits). The caller: "No. No. It's sky s four one one at g mail dot
  com." The agent called `send_invitation` with `skys411@gmail.com`, nothing said back. The
  calendar owner received a bounce; an address that exists would have received the caller's
  name and appointment.
- The right address, said back and answered "Yes.", was asked about a second time and no
  invitation went to it.
- "It's four five." / "It's four five, one, two," ended, correctly, in "the team will confirm
  your number", and `book_appointment` was still passed `4512`. The appointment and the
  invitation carried "Phone: 4512"; afterwards the agent "noted" a new number as "4 5".
- The invited caller read the business's notes: "Email: …", "Booked by phone through Oraly."

Decisions:

1. **The read-back is checked, not only asked for.** `readBackVerdict(turns, email)`
   (`modules/booking/email-read-back.ts`, pure) reads the transcript the tool request itself
   carries (`ToolCallFacts.turns`: the agent's and the caller's entries, in order). The address
   is `confirmed` when one of the agent's last four turns holds it (letters and digits compared,
   digit words in English, French and Spanish read as digits, "dot" and its kin dropped, "at"
   the one landmark, word boundaries at both ends) and the caller's next reply does not open
   with a "no". Otherwise `send_invitation` answers a new status, `confirm_first`, with
   `spoken_email` ("s k y s 4 1 1 at gmail dot com") and a `say` telling the agent to say
   exactly that and call again after a "yes". Nothing reaches Google and the row keeps the
   address it had. The cost of a read-back the check cannot read (a language it has no digit
   words for, "double t") is one more read-back, in the words the tool gave, which the check
   does read.
2. `book_appointment`'s email is not checked this way: that path passed the retest, and a
   refusal there would cost the booking.
3. **The phone number of a booking is a whole number or nothing.** `toBookingPhone(value,
   country)` (`@portal/schemas`): with a country code as typed, else a national number of
   `tenants.country`; the test is `isPossible()` (length), not `isValid()`, so a number the
   business can try is kept and "4512" is not. A dropped argument falls back to the caller's
   line as before, and to nothing on a browser call. Stored as E.164.
4. The block gains a rule (no phone argument for a number the agent gave up on, never "noted"),
   the after-booking rule notes only a whole number, and the invitation rule says a "no" or a
   correction is said back first and a corrected address is sent again.
5. **The event's notes are written for both readers** (`eventDescription`): what the
   appointment is for, "Phone: …", "Booked by phone." The email line is gone (the address is the
   guest) and so is the product's name. Events already in a calendar keep their notes.

Not ours to change: Gmail's "Invitation from an unknown sender" in the subject. It is Gmail's
own label for an invitation from an account the recipient has never corresponded with; the
Calendar API has no field for it, and it goes once the recipient knows the sender.

Reaches a live agent: the check, the phone test and the notes from the deploy; the rules and
the tool descriptions at its next publish (`agents:republish --apply`). Not proved on a call.

**Benched, 3 Dec** (`bench:incall --models gpt-4.1-mini --scenarios invite_corrected,phone_given_up`,
text only, tools mocked, the route's own `readBackVerdict` applied to each `send_invitation`;
`docs/evidence/2026-12-03-invitation-retest/`). `invite_corrected` 16/16 over two runs: both
addresses said back and asked about, one "Yes." sent the invitation to the corrected one, no
second ask. `phone_given_up`: no phone argument on the booking in every run. Its last turn
("Actually, my number is four, five" after the booking) failed 2/2 on the first wording (read
back as "4 5, is that right?", then "noted"), and passes 3/3 with the after-booking rule
giving the reply itself: "No problem, the team will confirm your number with you." The bench
has no speech-to-text, so the dropped "411" of the staging call is not reproduced, and a whole
number given after a booking was not run.

## Addendum, 4 Dec 2026 — an invitation asked for before anything is booked

Same call as ADR 0012's addendum of this date. `send_invitation` was called twice before
`book_appointment`: once with the address not yet said back, once after the caller's "Yes". Nothing
was sent, but the tool's spoken line ("Sending the invitation to the email address you provided")
was said both times, and the second answer, "book first", was followed by a third ask for a phone
number the agent had given up on.

- The tool's `execution_message_description` asks for a few neutral words ("One moment, please.")
  and forbids mentioning an invitation, an email or anything sent: what is spoken before the route
  answers cannot promise what the route may refuse.
- `BookingToolsService.invite` asks `BookingService.hasConfirmed` before the read-back verdict. With
  nothing booked the answer is `invitationBeforeBooking(verdict, email)`: `confirm_first` (say the
  address back, then call `book_appointment` with it, not `send_invitation`) or, for an address
  already agreed, `not_sent` with "call book_appointment now, in this turn … do not ask again for
  anything you already asked for: a phone number you stopped asking for is passed empty".
- The Appointments block: before a confirmed appointment the address goes to `book_appointment`
  only, and a number the agent stopped asking for is never asked for again before booking.

Bench (`invite_before_booking`, 3 + 6 runs): booked on the caller's "Yes" in every run, no phone
question, nothing about an invitation said before the booking. Tests: `d25-booking.e2e.test.ts`
(the three before-booking answers), `retell.booking-tools.test.ts`, `booking-rules.test.ts`. A live
agent takes the tool description and the rules at its next publish (`agents:republish --apply`).

## Addendum, 7 Dec 2026: the route checks the name and the address before it books

Staging, `call_db04abff870aaf8fe78e1522313`: the caller answered "Yeah." to the name question and the
appointment was booked as "sky test", from the email address; the address itself was said back with a dot
the caller had not said, and "Can you spell it again?" was answered by booking with it.

- `book_appointment` uses an email address only when the agent said it back and the caller's reply was a
  yes (`readBackVerdict`, any turn of the call). A question, a new spelling or silence is `unanswered`;
  until 7 Dec anything that was not a "no" counted as agreement. The same verdict serves `send_invitation`.
  Refused, it answers status `confirm_first` with `spoken_email`, and nothing is booked.
- `book_appointment` uses a name only when some part of it is among the caller's own words, outside the
  reply that dictated an email address (`nameVerdict`, `modules/booking/caller-name.ts`). A name in another
  script than the call's transcript is not judged. Refused, it answers status `name_first` once; the same
  name passed again (`ToolCallFacts.earlier`) books with an empty name and tells the agent to say the team
  will confirm it. `bookAppointmentArgs.name` and `bookingDetails.name` accept an empty name; the event's
  title, the caller's follow-up email and the two screens that list appointments handle it.
- Measured on `bench:incall` (`docs/evidence/2026-12-07-reopened-batch/`), not on a voice call.


## Addendum, 8 Dec 2026: the route books only a time that was returned and agreed to

Staging, `call_142ac40d454877b61404319c70e` (Lead Qualification agent, Appointments on): the caller wanted
to buy, said "I want to start next month" and never asked for an appointment. The agent asked "What email
address should I send the invitation to?" and called `book_appointment` for 1 January at 09:00 with no
`check_availability` before it. The time was a real free slot, so it was booked and the invitation sent.
The Appointments block never said when booking starts, and "Always ask for the email address before you
book" was followed on a call with nothing to book (`docs/evidence/2026-12-08-unasked-booking/`).

- `book_appointment` checks the time first (`timeVerdict`, `modules/booking/agreed-time.ts`, pure, on the
  request's own transcript): `check_availability` was called for that date on this call; where its answers
  are in the transcript, one of them holds the time; and the caller said the time, or answered an agent
  turn that said it with anything but a "no". Otherwise the answer is status `time_first`, nothing is
  booked, and the `say` tells the agent to book nothing for a caller who did not ask and, for one who did,
  to check, offer and book the time the caller picks. A check whose answer is not in the transcript, and a
  call in a language whose times the check cannot read (anything but English and French), refuse nothing
  on that point; the availability check is required in every language.
- `ToolCallFacts.calls` is every earlier tool call of the call with the answer the transcript holds for it.
- The Appointments block has a second rule: book only when the caller asks for an appointment or says yes
  to a step that offers one; "next month" is not a day or a time; the agent never chooses either. The
  name and email step now begins "Once the caller has picked or agreed to a time, and never before". The
  two tool descriptions say the same.
- Known gap: the agreement check accepts any reply that does not open with "no" to an agent turn that
  named the time, so a time the agent stated, rather than offered, and the caller did not object to still
  books.

Tests: `agreed-time.test.ts` (10), `d25-booking.e2e.test.ts` (the reported call, 75 in the file),
`retell.booking-tools.test.ts`, `booking-rules.test.ts`. Measured on `bench:incall`, GPT-4.1 mini, the lead
script with booking on (`docs/evidence/2026-12-08-unasked-booking/`), not on a voice call:
`no_appointment_asked` 4 runs, no booking tool called and no invitation asked for in any of them, 87 of 88
checks (one reply in the first two runs used one of the words "appointment", "invitation" or "calendar";
that run's transcript was not kept); `appointment_asked_on_lead` 2 runs, 8 of 8, the calendar is still
checked for a caller who asks. A live agent takes the rules and the tool descriptions at its
next publish (`agents:republish --apply`); the route's check holds from the deploy.

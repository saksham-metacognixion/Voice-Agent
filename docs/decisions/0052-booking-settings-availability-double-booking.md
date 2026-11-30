# 0052 — Booking: settings, free times and double-booking protection (30 Nov 2026)

## Problem
The calendar connection (ADR 0051) says where an appointment goes. Three more things are needed
before the agent's tool call (ADR 0050) can be wired: what the business allows (appointment
length, booking hours, buffers), which times are free, and a booking that two callers cannot both
get. This is those three subtasks of ClickUp "Google Calendar integration". The tool route, the
prompt rule, the follow-up email and the bookings screen are their own subtasks and are not here.

The task fixed the protection in three sentences: one booking at a time per calendar, Google
checked again right before the event is created, and a by-hand event added at the same instant
is an accepted gap for v1.

## Decision

**Settings**

1. **One row per workspace** (`booking_settings`, `tenant_id` the key), separate from the
   connection: disconnecting and connecting another account keeps the hours.
2. **Five numbers and a schedule** (`bookingSettings` in `@portal/schemas`): `appointment_minutes`
   (5 to 480), `buffer_before_minutes`, `buffer_after_minutes` (0 to 120), `min_notice_minutes`
   (0 to 7 days), `max_days_ahead` (1 to 90), all but the last in steps of 5, and `hours`. The
   task named length, hours and buffers; the notice and the days ahead are there because free
   times need a first and a last moment, and a constant would have been a rule nobody could see.
   Defaults 60 minutes and 30 days are proposals.
3. **Booking hours are the business-hours shape without a zone** (`days`, `closed_dates`,
   `date_overrides`), read in `tenants.timezone`. The calendar's own zone is not used: the times
   are the business's wall clock, and everything computed from them is an instant. A write also
   needs at least one opening, and no opening shorter than one appointment (`bookingSettingsInput`).
   A workspace whose zone `Intl` cannot read cannot save (`WORKSPACE_TIMEZONE_INVALID`).
4. **Nothing is bookable until it is saved.** `GET /booking/settings` answers a proposal marked
   `saved: false` (30 minutes, no buffers, the workspace's business hours when it has set them,
   Monday to Friday 9 to 5 otherwise). No row is written by reading.

**Free times**

5. **One pure calculation, in `@portal/schemas`** (`booking.ts`), like `isOpen`: `freeSlots` is
   what the API answers with, `slotProblem` is what a booking is checked against, and the portal
   previews with `candidateSlots`. They cannot disagree.
6. **Start times**: from each opening's first minute, one `slotStepMinutes` apart, while a whole
   appointment still fits before the opening ends. The step is the appointment plus the *larger*
   of the two buffers, so appointments booked one after another leave exactly the gap the business
   asked for (30 minutes with 10 after: 9:00, 9:40, 10:20). A time is free when nothing busy
   touches `[start − before, end + after)`. The buffers may fall outside the booking hours; the
   appointment may not.
7. **Wall clock to instant is `zonedInstant`**: a time the clocks skip is moved past the gap, a
   time that happens twice is its first occurrence (the offset is read a day either side of the
   time as well as at it, which is what makes that true east of UTC too). An opening that runs past midnight is followed
   into the next date and cut at midnight before a date that is closed all day, as §13.9 does.
8. **Busy is what Google's free/busy reports for the chosen calendar, plus our own bookings still
   being made** (`pending` rows younger than `PENDING_FRESH_MS`, 2 minutes). Free/busy needs
   `calendar.freebusy` only and says when, never what. Our `confirmed` rows are *not* added: their
   event is in the calendar, and when the business deletes that event the time must be free again.
9. **`GET /booking/availability`** (any member, up to 14 dates, grouped by date in the workspace
   zone) is the same answer the tool will give, so the owner can check it on the screen.

**Double-booking protection and booking records**

10. **One row per attempt, written before the calendar is asked** (`bookings`):
    `pending → confirmed | failed`, and `confirmed → cancelled` when the event is found gone.
    `failure_reason` is one of ours (`bookingFailureReason`), never the provider's words. A refusal
    decided before the calendar could be reached at all (not set up, not a time the settings
    offer, too soon, too far) writes no row: it is the same answer every time it is asked.
11. **The row's id is the event's id** (`eventIdFor`: the uuid without dashes, which is inside
    the characters Google accepts). Google answers 409 to an id it already holds, so an insert
    sent twice creates one event, and an attempt that got no answer can be settled later by asking
    whether the event exists.
12. **One booking at a time per calendar**: `lock:booking:{ws}` in Redis (`SET NX`, the holder's
    token, 60 s), held from the look at our own rows to the insert's answer. A booking that
    cannot take it within 4 s is refused `busy` and records nothing. Redis down = not acquired =
    refused: this is not the §13.9 path and never fails open.
13. **The database refuses what the lock should have prevented**: `bookings_no_overlap_excl`, an
    exclusion constraint (`btree_gist`) on `(tenant_id, calendar_id, tsrange(starts_at, ends_at))`
    for rows that are `pending` or `confirmed`. A lock that expired under a slow holder cannot
    produce two bookings of one time.
14. **Google is checked again right before the insert**: free/busy for the appointment and its
    buffers, after the `pending` row is written and before the event is created. Busy = `failed`
    / `slot_taken`, no event.
15. **Under the lock, our own rows around the time are settled from the calendar first**
    (`settleHeld`). Nobody else is booking, so a `pending` row there was cut off: its event exists
    (`confirmed`) or does not (`failed` / `abandoned`). A `confirmed` row whose event is gone
    becomes `cancelled` and frees its time. If the calendar cannot say, the row keeps its time
    and the new booking is refused. Amended 30 Nov (review):
    - **A row follows its event.** `eventExists` answers where the event is now; a row whose
      event the business moved is moved with it (`follow`), so the old time is bookable and the
      new one is ours. Moved onto another booking of ours, the row keeps its old time.
    - **"No such event" is believed only from a calendar that is still there.** Google answers
      the same 404 for a missing event and a missing calendar, so the gateway asks the account's
      calendar list before it answers null; a calendar that is gone is `GoogleCalendarMissing`
      and nothing is cancelled.
    - **All rows are asked about at once**, and nothing is written unless every answer came: the
      step costs one request's deadline however many rows touch the time.
16. **No answer to the insert is not a refusal.** The row stays `pending`, the caller hears
    `not_confirmed` / `calendar_unavailable`, and the row is settled by decision 15 the next time
    someone books around it. This is ADR 0050 decision 6 made mechanical. A refusal Google states
    (a 4xx) is `failed` at once. Amended 30 Nov (review): **"confirmed" is answered only by the
    request that moved the row to `confirmed`.** An event is not sent later than
    `BOOKING_INSERT_BY_MS` after the lock was taken, so a slow booking cannot finish after the
    lock ended. If the row was written off while the insert was on its way all the same (the
    lock was lost), it is put back when its time is still its own; when the time has gone to
    another booking the caller hears `abandoned` and ops gets `booking_event_without_booking`.
17. **Two keys for two kinds of repeat** (ADR 0050 decision 4). `tool_call_id` is unique per
    workspace (`bookings_tool_call_once_idx`): a repeat while the first attempt runs waits up to
    6 s for its row and returns it, a later repeat returns the stored outcome, and neither asks
    Google anything. The same call asking again for the time it already holds (a new
    `tool_call_id`) is answered with that booking. Amended 30 Nov (review): a repeat that finds
    its row still `pending` takes the lock like any booking. With the lock nothing is being
    made, so the row was cut off and the calendar is asked (`settleCutOff`): the event is there
    = that booking, confirmed; it is not = `abandoned`, after which the same call asking again
    gets a fresh attempt, and the platform's retry of the same tool call is answered `abandoned`
    (the tool call has its one row). A repeat that cannot get the lock waits for the row, 6 s in
    all.

    Amended 30 Nov (second review): **"no event" about a young `pending` row is not yet an
    answer.** The insert's 5 s deadline is ours, not Google's, so a request we stopped waiting
    for can still create its event. A `pending` row younger than `PENDING_FRESH_MS` (the 2
    minutes availability already uses) whose event is not there keeps its time: `settleHeld`
    returns it as held (`slot_taken` for another caller) and `settleCutOff` answers
    `calendar_unavailable` with the row's id. Only an older row is written off as `abandoned`.
    Before this, the next booking wrote the row off at once, booked the time itself, and the
    first event could land beside it with no alert. `book()` also takes `answerBy` (epoch ms,
    for the tool route's own deadline, ADR 0050): the lock wait, the wait for a twin and each
    calendar request are cut to fit, and no event is sent with less than `BOOKING_MIN_INSERT_MS`
    (2 s) left. A token refresh is not cut. A `start` that is not a time is `not_a_slot`.
18. **The event**: "Appointment with <name>", the phone, email and notes in the description, the
    start and end as instants with the workspace zone. With an email the caller is an attendee
    and Google sends the invitation (`sendUpdates=all`); without one nobody is invited.
19. **Google's refusals are read in one place** (`CalendarService.readingGoogle`, used by
    `withCalendar`): a refused grant marks the connection once, a calendar that is gone is
    `CALENDAR_NOT_SELECTED`, a 5xx, a 429 or a 403 quota is an outage. `GoogleRejected` is the
    4xx that is none of those: a booking records it as `calendar_rejected`, the availability
    route logs it and answers `UPSTREAM_UNAVAILABLE`. `from` on that route must be a real date
    between 2000 and 2099.

## Routes
| Route | Who | Answers |
| --- | --- | --- |
| `GET /booking/settings` | any member | `bookingSettingsResponse`: `saved`, `settings`, `timezone`, `updated_at` |
| `PUT /booking/settings` | owner, admin | the same; `VALIDATION_FAILED`, `WORKSPACE_TIMEZONE_INVALID` |
| `GET /booking/availability?from=&days=` | any member | `availabilityResponse`; `BOOKING_NOT_CONFIGURED`, `CALENDAR_NOT_CONNECTED`, `CALENDAR_RECONNECT_REQUIRED`, `CALENDAR_NOT_SELECTED`, `NOT_CONFIGURED`, `UPSTREAM_UNAVAILABLE` |

No route books. `BookingService.book()` is what the tool route will call.

## Checked
- `shared/schemas/src/booking.test.ts` (30): the zone arithmetic on both clock changes, the grid
  with and without buffers, split days, closed dates, overrides, openings past midnight, the
  notice, the days ahead, and every refusal of `bookingSettingsInput`.
- `backend/api/test/d25-booking.e2e.test.ts` (47), the real gateway against `FakeGoogle`
  (`test/google-fixtures.ts`), the real lock and the real constraint: settings per workspace,
  roles and isolation; free times minus busy, with buffers, with an in-flight booking; two
  callers for one time (one event); five times at once (five events); the lock held by someone
  else; the constraint with no lock; the platform's retry while the first attempt runs; the model
  asking again; an insert whose answer was lost, with and without the event; an event the
  business deleted; a refused grant; a deleted calendar. Since the 30 Nov review: an event the
  business moved; a calendar gone while it holds appointments; a cut-off attempt asked for again
  on the same call and by the platform's retry; a row written off while its event was on its way;
  a refused free/busy question; an in-flight booking on another calendar.
- `google-calendar.gateway.test.ts` (14, 8 of them new): the three new calls and how each failure is read.
- `backend/db/test/rls.e2e.test.ts` (40): both tables in the isolation matrix.
- `frontend/web/src/dashboard/booking-view.test.ts` (14) and the message catalogues.
- **In a browser, against Google itself, 30 Nov** (local stack, the dev client): a calendar
  chosen, settings saved, the free times of the next seven days read from the real calendar,
  the account disconnected (`revoked: true`), connected again through Google's consent screen
  and the calendar chosen again. Light, dark, Arabic and a 390 px viewport.
- **A real booking, against Google itself, 30 Nov** (`pnpm --filter @portal/api verify:booking`,
  the dev client, through `BookingService.book()`): the event created under the row's id at the
  booked time; the same tool call and the same call asking again answered with that booking;
  free/busy reporting the time taken at once (24 free times → 23); another caller refused
  `slot_taken`; a second insert under the same id answered 409 and the event unchanged; the
  event deleted in the calendar read as no event (the 404 path and the calendar-list entry it
  asks for), the time offered again, booked by a new caller, and the first row `cancelled`.
  The script deletes its events and rows.
- **Not checked against Google**: an event moved by hand (`follow`), a calendar deleted while it
  holds appointments, an invitation sent to an attendee (the script gives no email), and Cancel
  on the consent screen. These are covered by the stand-in only.

## Consequences
- `bookings` holds a caller's name, phone and email. The §17 retention purge, the workspace
  export and the delete request (ADR 0032) do not cover it yet.
- A `pending` row is settled only when someone books around its time. Until the confirmation
  subtask adds a sweep, a cut-off attempt can read `pending` on a screen for a long time. It never
  blocks a time for more than two minutes in an availability answer, and never wrongly at a
  booking.
- The step rule (decision 6) means a by-hand event in the middle of the day does not shift the
  grid: the times after it stay where they were, and the fragment before it may go unused.
- The appointment summary and description are English whatever the workspace's language.
- **An all-day event is a day in the calendar's zone, not the workspace's** (measured against
  Google, 30 Nov: an all-day event on 2 December in an `Asia/Kolkata` calendar is reported busy
  from 1 December 13:30 to 2 December 13:30 New York time, whatever `timeZone` the free/busy
  question carries). With the same clock on both sides it blocks exactly that day. With
  different clocks it blocks part of two, and the Appointments card says so
  (`calendarZoneMismatch` in `booking-view.ts`: offsets compared across the coming year, so two
  names for one clock are not a difference) and points at the closed dates, which follow the
  workspace zone. Reading the events themselves would be exact and was not done: free/busy says
  when, never what (decision 8).
- Staging needs `GOOGLE_OAUTH_CLIENT_ID`, `_SECRET` and `_REDIRECT_URI` in SSM and the staging
  redirect URI on the Google client before any of this can be tried there: on 30 Nov its
  Calendar tab read "Connecting a calendar is not available yet".
- The migration creates the `btree_gist` extension. RDS allows it for the master user, which is
  who migrates (ADR 0034).

## Second review, 30 Nov

Beside the amendment under decision 17:

- **A per-calendar free/busy error is "calendar gone" only when its reason is `notFound`.** Any
  other reason there (a quota, an internal error) is `GoogleUnavailable`, so the customer is not
  told to choose a calendar that is still there.
- **The form's problems are typed.** `bookingSettingsProblems()` in `@portal/schemas` returns
  kinds (`hours`, `no_hours`, `short`); `bookingSettingsInput` words them and the portal's
  `bookingFormProblem` reads the kinds, so rewording a message cannot change what the form says.
- **A Stripe Product's description changes after the version is in effect, never during the
  sync.** `StripePriceSyncService.describeProducts(version, config)` runs where
  `archiveSuperseded` does (after the flip, and at the start of the next publish or rollback for
  a version dated ahead). `StripeGateway.describeProduct` reads the Product and writes only a
  description that differs. A failure is logged and never fails a publish. `ensureProduct` no
  longer updates a Product it found.

Left as it was: `settleHeld` reads at most 10 rows around a time (more than that and the
exclusion constraint still refuses, as `slot_taken`); the event's summary and description are in
English whatever the workspace language, which needs a decision on whose language the calendar
owner reads.

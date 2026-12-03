# 3 Dec 2026 retest: ClickUp drafts not posted yet

ClickUp's daily limit (100 calls) was reached while filing. One Unit Testing card was filed:
https://app.clickup.com/t/14yhyvnen1h ("An invitation is sent only to an email address the agent
said back and the caller agreed to"). The two cards and the four bug-card comments below are not
posted. List `1300240000010014`, tag `adr-0050`, status `tests passing`, Test Framework = Vitest.

## Unit Testing card 2: A few digits are never saved as the phone number of an appointment (3 Dec)

Test Focus: Input validation. Mocked Services: External API.
Covered Component: `schemas/phone.ts: toBookingPhone; booking-tools.service.ts: book; prompting/booking-rules.ts`

**What it proves**
* A phone number passed for a booking is kept only when it is a whole number: "4512", "45" and "416555" are dropped.
* A whole number said without its country code is read in the business's country and saved in full ("4 1 6 5 5 5 0 1 2 3" → +14165550123).
* When a fragment is dropped on a phone call, the number the caller is calling from is kept instead; on a browser call no number is saved.
* The calendar event's notes carry no "Phone:" line when no number was kept.
* The agent's rules say: pass no phone number for one it gave up on, never say it has "noted" a few digits, and after a booking note only a whole number.

**Test 1**: `shared/schemas/src/phone.test.ts`, "a phone number dictated for an appointment"
**Command**: `pnpm --filter @portal/schemas exec vitest run src/phone.test.ts` → expected **26 passed**

**Test 2**: `backend/api/src/modules/prompting/booking-rules.test.ts`
**Command**: `pnpm --filter @portal/api exec vitest run src/modules/prompting/booking-rules.test.ts` → expected **12 passed**

**Test 3**: `backend/api/test/d25-booking.e2e.test.ts`, "keeps a dictated phone number only when it is a whole number" (needs local Postgres and Redis). Whole file: **72 passed**.

**Observed**: 26 passed, 12 passed, and 72 passed for the e2e file, 3 Dec 2026 (dev).

**Manual QA** (after the deploy and a republish of the agent): on a Luna salon browser test call, give "four five" and then "four five, one, two" when asked for the phone number, let it book, then open Settings → Calendar → Appointments and the invitation. Expect no phone number on the appointment and no "Phone:" line in the invitation. After the booking, say "it's four, five": expect "the team will confirm your number", not "I have noted your number as 4 5". Bug card: https://app.clickup.com/t/14yhyvnemru

## Unit Testing card 3: Calendar invitation notes read for the caller as well as the business (3 Dec)

Test Focus: Core behavior. Mocked Services: None.
Covered Component: `booking/booking.service.ts: eventDescription`

**What it proves**
* The notes on a booked event are: what the appointment is for, "Phone: <number>" when there is one, and "Booked by phone."
* The notes carry no "Email:" line and do not name Oraly.
* The same notes are sent when an address is added after the booking.

**Test 1**: `backend/api/src/modules/booking/event-summary.test.ts`
**Command**: `pnpm --filter @portal/api exec vitest run src/modules/booking/event-summary.test.ts` → expected **4 passed**

**Test 2**: `backend/api/test/d25-booking.e2e.test.ts`, "sends the invitation to an address given after the booking, once, and keeps it on the appointment". Whole file: **72 passed**.

**Observed**: 4 passed, and 72 passed for the e2e file, 3 Dec 2026 (dev).

**Manual QA** (after the deploy; no republish needed): book an appointment on a test call with a real email address and open the invitation. Expect the notes to show what it is for, your phone number if you gave a whole one, and "Booked by phone.", with no "Email:" line and no "through Oraly". Appointments booked before the deploy keep their old notes. Bug card: https://app.clickup.com/t/14yhyvnemg1

## Bug-card comments (post once the change is on staging; adjust the first line)

### 14yhyvnemcw: books without asking for an email / no invitation sent

On staging since 3 Dec 2026, 11:42 UTC (sha-a38256b); all 9 live agents republished at 11:50 UTC. Ready for retest.

Cause, from call_2f71086a2d9ac3d2134b70ff14c: the agent took the address it heard in "No. No. It's …" and sent the invitation with nothing said back. Only a rule asked for the read-back; nothing checked it.

What changed:
The invitation step now checks the call itself. An address is used only when the agent said that same address back and the caller's reply was not a "no". Otherwise nothing is sent, and the agent is handed the address to say one character at a time and told to send after a "yes".
A corrected address is sent again after its own "yes" and replaces the earlier one.


Retest (Luna salon, browser test call): book with no email, ask for an invitation and say an address quickly without spelling it. If a wrong address is said back, say "No, it's …". Expect the corrected address said back and asked about before anything is sent, one "Yes." to send it, and the invitation only in the right inbox.

Unit tests: https://app.clickup.com/t/14yhyvnen1h
Not proved on a real call.

### 14yhyvnehcq: asks to confirm a second time after "Yes"

On staging since 3 Dec 2026, 11:42 UTC (sha-a38256b); all 9 live agents republished at 11:50 UTC. Ready for retest.

On call_2f71086a2d9ac3d2134b70ff14c the second "is that right?" came after an invitation had already gone to a wrong address: the agent had a confirmed address and no instruction to send again. The rule now says a corrected address is sent again once the caller has said yes to it, in that same turn, without saying it back again.

One case where a second read-back is now on purpose: when the agent tries to send to an address it has not said back, the send is refused and it says the address back once.

Unit tests: https://app.clickup.com/t/14yhyvnen1h
Not proved on a real call; this wording has not been run on the bench.

### 14yhyvnemru: "Phone: 4512" saved on the appointment

On staging since 3 Dec 2026, 11:42 UTC (sha-a38256b); all 9 live agents republished at 11:50 UTC. Ready for retest.

Cause: the booking step accepted any text as the phone number, so the few digits the agent heard were saved.

What changed:
A phone number is saved on an appointment only when it is a whole number for the business's country. A fragment is dropped; on a phone call the number the caller is calling from is kept instead, on a browser call none.
The agent is told to pass no number it gave up on, and never to say it has "noted" a few digits: it says the team will confirm the number.

Unit tests: card 2 above, once filed.
Not proved on a real call.

### 14yhyvnemg1: invitation wording

1) "Invitation from an unknown sender:" is Gmail's own label. Gmail adds it to an invitation from an account the recipient has never exchanged mail with (here, the Google account that connected the calendar). Nothing we send sets or removes it, and it goes once the recipient knows the sender. Not fixable from our side.

2) On staging since 3 Dec 2026, 11:42 UTC. The event's notes are now written for both readers: what the appointment is for, the phone number, and "Booked by phone." The "Email:" line and "through Oraly" are gone. The phone number stays, because the business needs it in its calendar and the caller is reading their own number; "Phone: 4512" itself is fixed on 14yhyvnemru. Appointments booked before the deploy keep their old notes. No republish needed.

Unit tests: card 3 above, once filed.

### 14yhyvnemgv: wrong email said back (status is still "reopen")

The last retest comment says Pass and "Moving to complete", but the card is still in "reopen". No code change; the status needs moving.

---

## Unit Testing card (not booking): Wallet invoices, View and PDF read fresh links from Stripe

List `1300240000010014`, status `tests passing`, tag `wallet-invoices`. Framework Vitest. Mocked: the Stripe read (`StripeGateway.invoiceLinks`); real database.

**What it proves**

- `GET /wallet/invoices/:id/links` answers the invoice page and PDF links as Stripe issues them at that moment, not the ones stored when the invoice was paid (those expire).
- The stored row is updated with the fresh links.
- Another workspace's invoice, an unknown id and a malformed id are 404, and Stripe is not asked.
- An editor gets 403 (owner and admin only).
- When Stripe cannot be reached the answer is 503 `UPSTREAM_UNAVAILABLE` in our own words, and the stored links are left as they were.

**Test**

- File: `backend/api/test/d6-billing.e2e.test.ts`, describe `invoices`, case "View and PDF read the links from Stripe when asked: the stored ones expire"
- Command (needs Postgres and Redis): `pnpm --filter @portal/api exec vitest run --config vitest.e2e.config.ts test/d6-billing.e2e.test.ts -t "invoices"`
- Expected: 4 passed, 9 skipped. Observed 3 Dec 2026: 4 passed, 9 skipped.

**Manual QA (after the change is on staging)**

1. Wallet & billing → Invoices, on an invoice more than a month old (S45ZTIY5-0001, 30 Sep).
2. Press PDF: a PDF file downloads and the wallet page stays open.
3. Press View: the invoice page opens in a new tab.

Covered component: `InvoicesService.links` (`backend/api/src/modules/billing/invoices.service.ts`), `InvoiceActions` (`frontend/web/src/components/dashboard/wallet/wallet-sections.tsx`).

# 0059 — Free-trial credits pay for browser test calls only

- Status: accepted
- Date: 25 Dec 2026
- Spec: §5.4 (wallet rules, free trial), §5.3 (number rental), §13.9 (inbound check), §14 (metering)

## Context

§5.4 gives a new workspace 20 trial credits for "browser test calls only (no phone number
until first purchase)". The second half was enforced: a number needs a paid pack
(`PURCHASE_REQUIRED`, ADR 0045). The first half was not, once a pack was bought. All credits
sat in one balance, spent soonest-to-expire first, and a trial lot lapses in 30 days, so the
leftover trial credits were the first credits a new customer's number rental and real calls
drew down.

On 23 Dec 2026 Pramod asked that no purchased number be funded by free trial credits. On
25 Dec he was asked whether trial credits should be usable for web testing only, even after a
purchase, and answered "Yes only for the web testing".

## Decision

1. **A trial lot is marked.** `credit_lots.test_only` (default false). `WalletService.trialGrant`
   is the only writer of `true`; the migration marks every lot an existing `trial` ledger row
   created. A staff adjustment, a purchase, a top-up and a refund reversal create ordinary lots.

2. **Three pools, decided in one pure function.** `drawableLots(lots, pool)` in
   `modules/wallet/fifo.ts`:
   - `test_call`: a `call` debit with `browserTest: true`. Trial lots first, then paid lots.
   - `paid`: every other `call`, `transfer`, `rental`, `kb` and `refund` debit. Trial lots are
     never drawn. What the paid lots cannot cover is the overdraft, as when no lot was left.
   - `any`: a staff `adjustment`, which may take back whatever is there, soonest to expire first.

   A browser test is `isTestCall(call) && channel = web` (ADR 0029): W5 and the D3 Test tab.
   "Call my phone" and the forwarding test ring a real line and are paid; so is the website
   widget, which is a real caller on the `web` channel.

3. **Two balances.** The total is still Σ `credit_ledger.delta`, and a ledger row's
   `balance_after` is still the total. The **spendable** balance is the total without the
   credits in live trial lots. `bal:{ws}` now caches the spendable figure and
   `WalletService.balance()` answers it, so every existing money decision reads it without
   being touched: the §13.9 inbound check, the reservation ceiling, the widget and phone
   mints, the outbound gate, the number-purchase check, auto top-up, the money-at-risk MFA
   rule. Rental (`bind` and the hourly job) reads `WalletTx.spendableInTx()`.
   `WalletService.balances()` answers `{spendable, test_credits, total}`; the browser test
   mint and every screen use the total.

4. **An overdraft is always on the spendable side.** A new paid lot settles against the
   spendable balance (`lotRemainingAfterSettling(credits, spendable)`), and a trial lot
   settles nothing. Σ live lots − overdraft = total still holds.

5. **Low-balance alerts** are measured on the spendable balance once a pack has been bought,
   and on the total before that (the trial is all such a workspace has).

6. **The customer sees one balance and one line.** `GET /wallet` answers `balance` (total) and
   `test_credits`. Where trial credits are left, the D1 credits card and the D5 balance card
   say so (`TestCreditsNote`); the "out of credits" colours, the live indicator and "Add
   number" judge on `balance − test_credits` (`spendableCredits`, `toneBalance`).

## Consequences

- A paid customer's leftover trial credits no longer reduce their first rental or their real
  calls. They stay usable for browser tests until the trial lot lapses.
- A trial workspace's spendable balance is 0. That changes nothing it could do before: it had
  no number and could not place a phone test. It does stop a trial workspace's website widget
  from spending trial credits on real visitors.
- After the deploy, `bal:{ws}` may still hold the old total for up to its one-hour TTL, so a
  workspace with a live trial lot is overstated by at most the trial size until then.
- The credit history's "remaining" column is the total. A row can read 170 while 150 is
  spendable; the balance card's line explains the difference.
- The console's wallet tab shows the total and does not yet mark a trial lot.
- Exit check: `modules/wallet/fifo.test.ts`, `test/wallet.e2e.test.ts` ("free-trial credits
  pay for browser test calls only"), `frontend/web/src/dashboard/wallet-view.test.ts`.

## Rejected

- **Forfeit leftover trial credits at the first purchase.** Simpler, but it takes credits away
  from a customer at the moment they pay.
- **Change `credit_ledger.balance_after` to the spendable figure.** The table is append-only and
  its history would mean two different things on either side of the deploy.
- **A second Redis key for the trial remainder.** The hot path would read one more key, and a
  missing key would have to be read as zero, which is the unsafe direction.

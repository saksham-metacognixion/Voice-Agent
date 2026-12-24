# 0058 — Test phone numbers need an approval to buy

- Status: accepted
- Date: 23 Dec 2026
- Spec: §5.3 (number rental), §11, §13.8 (activation step `provision`)

## Context

On 23 Dec 2026 the voice platform workspace that every environment shared held 17 bought
numbers: 9 named `dev-…`, 4 `staging-…` and 4 others, one of them prod's only number. The
December invoice carried them as one line, 17 numbers for $34.00. Pramod confirmed all 17
were for testing and asked for them to be removed, and they were deleted by hand the same
day. The platform then showed no numbers.

Nothing in the code buys a number on its own. An agent whose number is gone and that has no
pending phone plan fails activation with `no_plan`. Every purchase came from a person:

- **Every go-live buys a number.** W7 activation provisions the plan's number, and each QA
  run through the wizard on a fresh workspace adds one more rental.
- **Nothing gives a test number back.** The rental job releases a number only after
  `release_after_days_at_zero_balance` (30) days at a zero balance, and dev and staging
  wallets are kept topped up. Deleting an agent does not release its number either: the
  delete is refused while a number points at the agent.
- Only `scripts/d6-staging-verify.ts` releases what it bought. Seeds and hand testing leave
  their numbers behind.

Since 23 Dec, local boxes and staging use their own platform workspace (`oraly-dev`), so their
numbers no longer appear on prod's invoice. They would still pile up on that workspace's
invoice.

## Decision

**Outside prod, the gateway refuses to buy a number unless a person approved it, and the
approval ends on its own.**

- `numberPurchaseApproval()` (`modules/retell/number-purchase-policy.ts`, pure) allows a
  purchase in `dev`, `ci` and `staging` only while `NUMBER_PURCHASE_APPROVED_UNTIL` is an ISO
  instant in the future and no more than `MAX_APPROVAL_DAYS` (7) ahead. Unset, a bare date,
  a time with no zone (`Z` or an offset is required: without one it would be read on the box's
  own clock), unreadable, past or too far ahead means refused. `prod` is never gated: a customer's number
  is the product, paid from their credits. An unset `APP_ENV` reads as prod, as every other
  gate does (`resolveAppEnv`); `pnpm doctor` fails on it.
- It is checked in `RetellGateway.createPhoneNumber`, the one call that buys, before the
  platform is asked, so a go-live, `POST /numbers/buy`, a staff reprovision and a script are
  all covered. `RetellConfig` reads the variable at boot; the end is compared with the clock at
  each purchase, so an approval lapses without a restart.
- `NumberProvisioningService.purchase` turns the refusal into
  `ProvisioningError('purchase_not_approved')`, which is permanent: the activation stops on its
  first attempt with "Buying phone numbers is switched off in this test environment".
- **The same answer is asked before anything is created** (24 Dec, after review: every QA
  go-live on staging otherwise left a `failed` number row and paged ops for the expected case).
  `RetellGateway.numberPurchaseApproval()` is read by the activation's `provision` step before
  the number row exists (`NumberProvisioningService.assertPurchaseApproved`, bought numbers
  only, after the billing checks) and by `POST /numbers/buy`, which answers
  `409 NUMBER_PURCHASE_NOT_APPROVED` with no row and no job. An activation that ends on
  `purchase_not_approved` sends the customer's `failed` frame and writes the job row, and
  raises no `activation_failed` alert and no error report. The gateway check stays as the
  backstop for an approval that runs out in between. The portal has no translated line for the
  code: only a test environment answers it.
- SIP imports (Option C) cost nothing and are not gated. `FakeRetellGateway` does not buy, so
  the e2e suites are unaffected.

How to approve a purchase on staging: put `NUMBER_PURCHASE_APPROVED_UNTIL` in
`/voice-agent/staging/` through `infra/scripts/ssm-put-env.sh`, redeploy, buy, then remove it
and release the number (D4 or the console) once the test is over.

## Consequences

- QA on staging stops at W7's provision step unless a purchase was approved. W5 browser tests,
  "Call my phone" (it rings from an existing number) and SIP imports are unchanged.
- Prod's database still held one of the deleted numbers as `active` on 23 Dec (the platform
  side was already gone). It is released through the console's number release, which treats the
  platform's 404 as "already gone", stops the rental and drops `num:{e164}`.

## Not done

- A pool of test numbers that activation re-binds instead of buying.
- A daily release of test-environment numbers with no calls in 7 days.
- Whether the December line is credited for numbers deleted mid-period is the platform's answer
  to give (billing or support), not something the code can see.

## Addendum, 24 Dec 2026: numbers nobody pays for

A read-only check of prod on 24 Dec found no number held and none on the platform, the stale
row released, one first-month rental charged once, and the hourly `number-rental` tick running
with nothing due. Three gaps in the code were closed the same day. All three run inside the
existing daily `number-release` tick; no schedule was added.

- **A bought number left by a failed activation is given back.** A row that ends `failed` with a
  bought number kept it on the platform for good: billed to us monthly, never charged rental
  (the sweep charges `active` and `paused` rows). `NumberRentalService.releaseFailedPurchases`
  takes rows `failed` for `FAILED_PURCHASE_HOLD_HOURS` (24, so a customer who tops up and retries
  the same day meets the number still there) and calls
  `NumberProvisioningService.releaseFailedPurchase`: platform first (404 = gone), then the row
  forgets the number and stays `failed`, so a later retry re-cuts it from the plan and buys
  again. Audit row `number.released_failed_purchase`; a platform refusal leaves the row as it was
  and raises `number_release_failed`. SIP imports are left alone. Whether the platform bills a
  full month for a number held a day is not known; the 24 hours are a constant, not a setting.
- **The platform's list is compared with our rows every day.** `reconcileInventory` →
  the pure `inventoryDiff()` (`modules/numbers/number-inventory.ts`): a platform number no
  non-released row holds, and an `active` / `paused` row the platform does not list. Either
  raises one `number_inventory_mismatch` ops alert per run. It releases, buys and rewrites
  nothing. Outside prod only numbers carrying this environment's name prefix count (local boxes
  and staging share a workspace). A list the platform cannot give whole decides nothing.
- **A renewal that could not be charged pages operations.** `chargeDue` raises
  `number_rental_failed` with the numbers and errors; it used to log only. The next hourly run
  still retries the period.

Not changed, and owed a decision: the first month may still be taken on the grace overdraft, trial
credits are not kept apart from rental once a pack is bought, and the 30-day unpaid holding period.
A real monthly renewal has not been observed on prod: no number has been held a month there.

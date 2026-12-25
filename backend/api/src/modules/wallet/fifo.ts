/**
 * FIFO lot consumption (§5.4): the credits closest to expiring burn first.
 *
 * Pure. The service loads the open lots for a workspace ordered by `expires_at`, hands
 * them here, and writes back what this returns. Keeping the arithmetic out of the
 * transaction makes it testable to the cent without a database.
 */

export interface OpenLot {
  id: string;
  remaining: number;
  /** A free-trial lot (ADR 0059): only a browser test call may draw it down. */
  testOnly?: boolean;
}

/**
 * What a debit may draw from (ADR 0059).
 *   - `test_call`: a test call placed from the browser. Trial lots first, then paid ones.
 *   - `paid`: everything a customer is charged for: a real call, a transferred leg, number
 *     rental, a knowledge fee, a refund reversal. Trial lots are never touched.
 *   - `any`: a staff adjustment, which may take back whatever is there, soonest to expire first.
 */
export type DebitPool = 'test_call' | 'paid' | 'any';

/** The lots `pool` may draw, in draw order. `lots` arrive soonest-to-expire first and keep that order within a group. */
export function drawableLots<T extends OpenLot>(lots: readonly T[], pool: DebitPool): T[] {
  if (pool === 'any') return [...lots];
  const paid = lots.filter((lot) => !lot.testOnly);
  if (pool === 'paid') return paid;
  return [...lots.filter((lot) => lot.testOnly), ...paid];
}

export interface LotDraw {
  id: string;
  /** Credits taken from this lot, > 0. */
  take: number;
}

export interface FifoAllocation {
  draws: LotDraw[];
  /** Part of `amount` no lot could cover — the overdraft the grace allowance absorbs. */
  uncovered: number;
}

/** Ledger deltas are 2 dp (§14.2). Half-up, and immune to 1.005-style float drift. */
export function roundCredits(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function allocateFifo(lots: readonly OpenLot[], amount: number): FifoAllocation {
  let left = roundCredits(amount);
  const draws: LotDraw[] = [];
  for (const lot of lots) {
    if (left <= 0) break;
    if (lot.remaining <= 0) continue;
    const take = roundCredits(Math.min(lot.remaining, left));
    draws.push({ id: lot.id, take });
    left = roundCredits(left - take);
  }
  return { draws, uncovered: Math.max(0, left) };
}

/**
 * How a new lot settles an overdraft first (§5.4 "next top-up settles it first"): a
 * balance of −6 and a 150-credit lot leaves the lot with 144 remaining. The ledger row
 * still records the full +150; only the lot is short.
 */
export function lotRemainingAfterSettling(credits: number, balanceBefore: number): number {
  if (balanceBefore >= 0) return roundCredits(credits);
  return roundCredits(Math.max(0, credits + balanceBefore));
}

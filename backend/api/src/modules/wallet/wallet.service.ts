import { Injectable, Logger } from '@nestjs/common';
import { Prisma, adminDb, isDuplicateCallDebit, isDuplicateRentalDebit, isDuplicateTransferDebit, withWorkspace, type LedgerReason } from '@portal/db';
import type {
  AutoTopup,
  CreditLotResponse,
  LedgerEntryResponse,
  LedgerExportRequest,
  LedgerQuery,
  Page,
  WalletResponse,
} from '@portal/schemas';
import { LEDGER_EXPORT_MAX_ROWS, autoTopup as autoTopupSchema } from '@portal/schemas';
import { cursorArgs, toPage } from '../../common/pagination';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';
import { RedisCache, redisKeys } from '../redis';
import { allocateFifo, drawableLots, lotRemainingAfterSettling, roundCredits, type DebitPool } from './fifo';
import { ledgerCsvHeader, ledgerCsvRow } from './ledger-csv';

/** Ledger rows read per round trip while streaming an export (the call export's batch). */
const LEDGER_EXPORT_BATCH = 500;

type Tx = Prisma.TransactionClient;

/** What a ledger write returns, as plain numbers. */
export interface LedgerWrite {
  id: string;
  delta: number;
  balance_after: number;
  reason: LedgerReason;
  ref_id: string | null;
  lot_id: string | null;
  /** True when this call was already debited and nothing was written (§14.2 idempotency). */
  duplicate: boolean;
}

export interface GrantInput {
  credits: number;
  reason: Extract<LedgerReason, 'trial' | 'purchase' | 'topup' | 'adjustment' | 'refund'>;
  /** When the lot lapses. Required for anything that creates a lot. */
  expiresAt: Date;
  purchaseId?: string;
  refType?: string;
  refId?: string;
  /** pricing_configs.version whose wallet_policy set the expiry. */
  policyVersion?: number;
  /** ADR 0059: a free-trial lot, spent only by browser test calls. Set by the trial grant alone. */
  testOnly?: boolean;
}

/**
 * A FIFO draw-down across live lots. `expiry` is deliberately not a debit reason: a lapsed
 * lot is written off by `WalletTx.expireLot`, which empties *that* lot rather than drawing
 * from the ones still open.
 */
export interface DebitInput {
  credits: number;
  /** `refund` (D13, SA9): the credits a refunded purchase granted are drawn back, `ref_id` = the refund id. */
  reason: Extract<LedgerReason, 'call' | 'transfer' | 'rental' | 'kb' | 'adjustment' | 'refund'>;
  refType?: string;
  refId?: string;
  /**
   * ADR 0059: a `call` debit for a test call placed from the browser, the one charge trial
   * credits may pay. Anything else draws paid lots only.
   */
  browserTest?: boolean;
}

/** The three figures of a wallet (ADR 0059). `total` = `spendable` + `test_credits`. */
export interface WalletBalances {
  /** What real calls, rental and every other charge can use. Negative down to −grace. */
  spendable: number;
  /** Live free-trial credits: browser test calls only. */
  test_credits: number;
  /** Σ credit_ledger.delta: what the customer sees as their balance. */
  total: number;
}

/** A listener for "the balance of this workspace changed" — D4 wires SSE, alerts, auto top-up. */
export type LedgerListener = (event: { workspaceId: string; write: LedgerWrite }) => void | Promise<void>;

/**
 * How long `bal:{ws}` may be believed without a writer touching it. The key is a cache,
 * never the truth, so anything that can leave a wrong value behind — a Redis restored
 * from an old snapshot, a write that lost its race with an outage — has to age out rather
 * than sit there forever. A stale *high* balance is the dangerous direction: the §13.9
 * inbound check would let a workspace spend credits it does not have. On the miss,
 * `balance()` rebuilds from the ledger and the inbound path does what ADR 0003 §12 says.
 */
export const BALANCE_TTL_S = 3_600;

/**
 * The wallet module (§5.4, §14, §15): the **only** code that writes `credit_ledger` or
 * `credit_lots`. Everything billable goes through here — purchases, trial grants, call
 * debits, rentals, expiry, staff adjustments — so there is one place where FIFO, the
 * grace overdraft, idempotency and the balance cache are right.
 *
 * Model
 *   - Total balance = Σ credit_ledger.delta. The ledger is the truth.
 *   - Spendable balance = total − the credits still in live free-trial lots (ADR 0059).
 *     Trial credits pay for browser test calls only, so this is the figure every money
 *     decision reads: the §13.9 inbound check, rental, a number purchase, auto top-up.
 *     It is what `bal:{ws}` caches (2 dp, string) and what `balance()` answers; rebuilt
 *     from the ledger and the lots whenever the cache is missing.
 *   - One ledger row per movement. A debit that spans several lots is still one row
 *     (the partial unique index on `ref_id WHERE reason='call'` needs it to be); the lots
 *     are drawn down FIFO by `expires_at` and `lot_id` names the first lot drawn.
 *   - A debit larger than every open lot leaves the lots at 0 and the balance negative.
 *     That is the §5.4 grace overdraft; the *next* grant settles it out of its lot first.
 *   - Every write runs under a per-workspace transaction-scoped advisory lock, so two
 *     concurrent debits cannot both read the same balance, and `bal:{ws}` is published
 *     while that lock is still held so the cache can only move in commit order. The lock
 *     is on the workspace, never global: workspaces never wait on each other.
 *   - A lapsed lot is written off before any movement, so credits cannot be charged once
 *     as an overdraft here and once again by the credit-expiry job.
 *
 * Connections: writes run on `adminDb` with an explicit tenant id — they come from
 * webhooks, jobs and staff, none of which has a customer request context. Customer reads
 * (`summary`, `lots`, `ledger`) run inside `withWorkspace(ctx)` so RLS is the second guard.
 */
@Injectable()
export class WalletService {
  private readonly log = new Logger(WalletService.name);
  private readonly listeners: LedgerListener[] = [];

  constructor(
    private readonly cache: RedisCache,
    private readonly config: PlatformConfigService,
  ) {}

  /** D4: SSE `wallet` topic, low-balance alerts, auto top-up trigger. */
  onLedgerWrite(listener: LedgerListener): void {
    this.listeners.push(listener);
  }

  // ------------------------------------------------------------------ balance

  /**
   * The **spendable** balance (ADR 0059): `bal:{ws}`, else rebuilt from the ledger. Free-trial
   * credits are not in it. Never throws on a Redis outage.
   */
  async balance(workspaceId: string): Promise<number> {
    const cached = await this.cache.get(redisKeys.balance(workspaceId));
    if (cached !== null) {
      const n = Number(cached);
      if (Number.isFinite(n)) return n;
    }
    return this.rebuildBalance(workspaceId);
  }

  /** Credits in live free-trial lots (ADR 0059): what a browser test call may spend on top of `balance()`. */
  async testCredits(workspaceId: string): Promise<number> {
    return liveTestCredits(adminDb, workspaceId);
  }

  /** Spendable, trial and total together: for a screen, or a decision that depends on which kind is left. */
  async balances(workspaceId: string): Promise<WalletBalances> {
    const [spendable, test] = await Promise.all([this.balance(workspaceId), this.testCredits(workspaceId)]);
    return { spendable, test_credits: test, total: roundCredits(spendable + test) };
  }

  /**
   * The spendable balance from the ledger and the lots, written back to the cache. The mismatch/miss repair path.
   *
   * Takes the wallet lock for the few milliseconds it needs, and for the same reason the
   * writers publish inside it: a rebuild that summed *before* a concurrent debit committed
   * and published *after* it would put the pre-debit balance back — stale-high, which is
   * the one direction the §13.9 inbound check cannot tolerate. Under the lock the sum
   * waits for the in-flight writer and lands its committed value.
   */
  async rebuildBalance(workspaceId: string): Promise<number> {
    return adminDb.$transaction(
      async (tx) => {
        await lockWallet(tx, workspaceId);
        const balance = await this.spendable(tx, workspaceId);
        await this.cacheBalance(workspaceId, balance);
        return balance;
      },
      { timeout: 5_000, maxWait: 5_000 },
    );
  }

  /** The one place `bal:{ws}` is written, so the TTL is never forgotten. */
  private cacheBalance(workspaceId: string, balance: number): Promise<boolean> {
    return this.cache.set(redisKeys.balance(workspaceId), balance.toFixed(2), BALANCE_TTL_S);
  }

  private async sumLedger(tx: Tx, workspaceId: string): Promise<number> {
    const agg = await tx.creditLedger.aggregate({ where: { tenantId: workspaceId }, _sum: { delta: true } });
    return roundCredits(agg._sum.delta?.toNumber() ?? 0);
  }

  /** Total − live trial credits, read in `tx`. Under the wallet lock this is the figure no concurrent write can move. */
  private async spendable(tx: Tx, workspaceId: string): Promise<number> {
    const [total, test] = await Promise.all([this.sumLedger(tx, workspaceId), liveTestCredits(tx, workspaceId)]);
    return roundCredits(total - test);
  }

  // ------------------------------------------------------------------ writes

  /**
   * Runs `fn` inside one transaction holding this workspace's wallet lock, then updates
   * the cache and notifies listeners for every ledger row `fn` wrote. Billing uses this to
   * mark a purchase paid and grant its credits atomically.
   */
  async withWallet<T>(workspaceId: string, fn: (tx: Tx, wallet: WalletTx) => Promise<T>, options: { timeout?: number } = {}): Promise<T> {
    const writes: LedgerWrite[] = [];
    let published = false;
    try {
      const result = await adminDb.$transaction(
        async (tx) => {
          await lockWallet(tx, workspaceId);
          const out = await fn(tx, new WalletTx(this, tx, workspaceId, writes));
          // Still inside the transaction, so still holding this workspace's wallet lock:
          // the next writer cannot even start until we commit, which is the only thing
          // that keeps `bal:{ws}` in commit order. Publishing after the commit instead
          // let two concurrent debits land backwards and leave a stale-high balance the
          // §13.9 inbound check would then spend against. This is the one piece of I/O
          // allowed inside a wallet transaction: Redis is compose-local, `RedisCache` is
          // bounded by its own timeout and never throws, so it cannot stall the pool.
          // The spendable figure, read once after every write of this transaction (ADR 0059):
          // a ledger row's `balance_after` is the total and still counts trial credits.
          if (writes.some((w) => !w.duplicate)) published = await this.cacheBalance(workspaceId, await this.spendable(tx, workspaceId));
          return out;
        },
        { timeout: options.timeout ?? 10_000, maxWait: 5_000 },
      );
      await this.notifyListeners(workspaceId, writes);
      return result;
    } catch (error) {
      // The transaction rolled back after we published its balance. Drop the key rather
      // than guess at the truth: `balance()` rebuilds it from the ledger on the next read.
      if (published) await this.cache.del(redisKeys.balance(workspaceId));
      throw error;
    }
  }

  /** Adds credits, creating a lot. Purchases, trial, top-ups, positive adjustments, refund reversals. */
  grant(workspaceId: string, input: GrantInput): Promise<LedgerWrite> {
    return this.withWallet(workspaceId, (_tx, wallet) => wallet.grant(input));
  }

  /**
   * Removes credits FIFO across open lots. Calls, rentals, KB fees, negative adjustments.
   *
   * Nothing here stops the balance going below −grace: for a call that is correct (the
   * §13.9 inbound check already bounded it via `max_call_duration_ms`, and a call in
   * progress is never cut for money), so the wallet cannot tell a legitimate overdraft
   * from a careless one. A recurring charge (§5.3 rental, KB fee) must check `balance()`
   * first and take the §5.3 "release after N days at zero" path instead of debiting into
   * an unbounded negative.
   */
  debit(workspaceId: string, input: DebitInput): Promise<LedgerWrite> {
    return this.withWallet(workspaceId, (_tx, wallet) => wallet.debit(input));
  }

  /**
   * The §14.2 call debit: idempotent on `call_id`, so a replayed `call_ended` returns the
   * original row with `duplicate: true` and moves nothing. The guarantee is the partial
   * unique index in Postgres; the pre-check only saves an exception on the common replay.
   */
  debitCall(workspaceId: string, callId: string, credits: number, options: { browserTest?: boolean } = {}): Promise<LedgerWrite> {
    return this.debit(workspaceId, { credits, reason: 'call', refType: 'call', refId: callId, browserTest: options.browserTest === true });
  }

  /**
   * D16: the transferred leg of a call, its own ledger row beside the call's. Idempotent
   * on `call_id` the same way (`credit_ledger_transfer_debit_once_idx`), so a replayed or
   * late `transfer_ended` returns the first row with `duplicate: true`.
   */
  debitTransfer(workspaceId: string, callId: string, credits: number): Promise<LedgerWrite> {
    return this.debit(workspaceId, { credits, reason: 'transfer', refType: TRANSFER_REF_TYPE, refId: callId });
  }

  /**
   * Runs one wallet operation inside a transaction **the caller owns**.
   *
   * `withWallet` opens its own transaction, which is right for everything that is only a
   * wallet movement. Workspace creation is not: §13.2 wants the tenant, the owner
   * membership, the notification defaults, the audit row *and* the trial grant to be one
   * atomic step, and nesting `adminDb.$transaction` inside another would take a second
   * pooled connection and deadlock against the advisory lock the outer one may hold.
   *
   * So this is the same body with the transaction supplied: it takes the per-workspace
   * wallet lock on the caller's `tx`, runs `fn`, and publishes `bal:{ws}` inside it, in
   * commit order, exactly as `withWallet` does (ADR 0010 §3). What it cannot do is notify
   * listeners — those must not fire before the caller commits — so it hands the writes
   * back and the caller calls `notify()` afterwards.
   *
   * There is still exactly one place that writes `credit_ledger`: this class.
   */
  async withWalletTx<T>(tx: Tx, workspaceId: string, fn: (wallet: WalletTx) => Promise<T>): Promise<{ result: T; writes: LedgerWrite[] }> {
    const writes: LedgerWrite[] = [];
    await lockWallet(tx, workspaceId);
    const result = await fn(new WalletTx(this, tx, workspaceId, writes));
    if (writes.some((w) => !w.duplicate)) await this.cacheBalance(workspaceId, await this.spendable(tx, workspaceId));
    return { result, writes };
  }

  /**
   * Fires the ledger listeners for writes made through `withWalletTx`. Call it **after**
   * the owning transaction commits: a `wallet` SSE frame for a balance that then rolled
   * back is a number the customer can see and the database cannot.
   */
  async notify(workspaceId: string, writes: LedgerWrite[]): Promise<void> {
    await this.notifyListeners(workspaceId, writes);
  }

  /**
   * §5.4 free trial for `userId`, credited to `workspaceId` if that person has never had
   * one. Expiry comes from the policy current now, recorded on the lot. Not reached by any
   * route: workspace creation calls `trialGrant` inside its own transaction.
   */
  async grantTrial(workspaceId: string, userId: string): Promise<LedgerWrite | null> {
    const { policy, configVersion } = await this.config.walletPolicy();
    if (policy.trial_credits <= 0) return null;
    return this.withWallet(workspaceId, (tx, wallet) =>
      this.trialGrant(tx, wallet, workspaceId, userId, policy.trial_credits, policy.trial_validity_days, configVersion),
    );
  }

  /**
   * The trial grant itself (ADR 0057): once per **person**, whatever number of workspaces
   * they create. The claim (`claimTrial`) and the ledger credit are written in the caller's
   * transaction, so they commit or roll back together; the claim's unique key is what makes
   * two concurrent workspace creations grant once. A workspace that already holds a trial
   * row gets nothing either (the pre-ADR 0057 rule, kept).
   */
  async trialGrant(
    tx: Tx,
    wallet: WalletTx,
    workspaceId: string,
    userId: string,
    credits: number,
    validityDays: number,
    configVersion: number,
  ): Promise<LedgerWrite | null> {
    if (credits <= 0) return null;
    const already = await tx.creditLedger.findFirst({ where: { tenantId: workspaceId, reason: 'trial' }, select: { id: true } });
    if (already) return null;
    const grantId = await claimTrial(tx, userId, workspaceId, credits);
    if (!grantId) return null;
    return wallet.grant({
      credits,
      reason: 'trial',
      expiresAt: addDays(new Date(), validityDays),
      refType: 'trial_grant',
      refId: grantId,
      policyVersion: configVersion,
      testOnly: true,
    });
  }

  /**
   * credit-expiry job (§13.11): every lot past `expires_at` with credits left becomes one
   * negative `expiry` row and an empty lot. Returns the rows written.
   */
  async expireLots(workspaceId: string, now = new Date()): Promise<LedgerWrite[]> {
    return this.withWallet(workspaceId, (_tx, wallet) => wallet.sweepExpired(now));
  }

  private async notifyListeners(workspaceId: string, writes: LedgerWrite[]): Promise<void> {
    for (const write of writes) {
      if (write.duplicate) continue;
      for (const listener of this.listeners) {
        try {
          await listener({ workspaceId, write });
        } catch (error) {
          this.log.error(`ledger listener failed: ${String(error)}`);
        }
      }
    }
  }

  // ------------------------------------------------------------------ customer reads (D5)

  async summary(ctx: WorkspaceContext): Promise<WalletResponse> {
    const { tenant, nextLot, lastPaid, balance, testCredits } = await withWorkspace(ctx, async (db) => {
      const [tenant, nextLot, lastPaid, sum, testCredits] = await Promise.all([
        db.tenant.findUniqueOrThrow({
          where: { id: ctx.workspaceId },
          select: { planTier: true, autoTopupJson: true },
        }),
        db.creditLot.findFirst({
          where: { tenantId: ctx.workspaceId, creditsRemaining: { gt: 0 }, expiresAt: { gt: new Date() } },
          orderBy: { expiresAt: 'asc' },
          select: { creditsRemaining: true, expiresAt: true },
        }),
        db.purchase.findFirst({
          where: { tenantId: ctx.workspaceId, status: 'paid' },
          orderBy: { createdAt: 'desc' },
          select: { credits: true },
        }),
        db.creditLedger.aggregate({ where: { tenantId: ctx.workspaceId }, _sum: { delta: true } }),
        liveTestCredits(db, ctx.workspaceId),
      ]);
      return { tenant, nextLot, lastPaid, balance: roundCredits(sum._sum.delta?.toNumber() ?? 0), testCredits };
    });
    // The read above is the truth *as of that read*, but it happened outside the wallet
    // lock, so a debit may have committed and published since. Fill a miss, never overwrite:
    // a plain SET here would put a stale-high balance back over a writer's fresher one.
    // The cache holds the spendable figure (ADR 0059), so the trial credits come off first.
    await this.cache.setIfAbsent(redisKeys.balance(ctx.workspaceId), roundCredits(balance - testCredits).toFixed(2), BALANCE_TTL_S);
    // The limits in force, not the plan's own: a staff override (SA2 "Edit overrides") is
    // enforced from `caps:{ws}` at once, and D5's plan line must say the same numbers.
    const caps = await this.config.capsFor(ctx.workspaceId);

    return {
      balance,
      test_credits: testCredits,
      plan_tier: tenant.planTier,
      concurrency_cap: caps.concurrency_cap,
      kb_allowance: caps.kb_allowance,
      expiring_next: nextLot
        ? { credits: nextLot.creditsRemaining.toNumber(), expires_at: nextLot.expiresAt.toISOString() }
        : null,
      last_pack_credits: lastPaid?.credits ?? null,
      auto_topup: parseAutoTopup(tenant.autoTopupJson),
    };
  }

  async lots(ctx: WorkspaceContext): Promise<CreditLotResponse[]> {
    const rows = await withWorkspace(ctx, (db) =>
      db.creditLot.findMany({ where: { tenantId: ctx.workspaceId }, orderBy: { expiresAt: 'asc' } }),
    );
    return rows.map((lot) => ({
      id: lot.id,
      purchase_id: lot.purchaseId,
      credits_total: lot.creditsTotal.toNumber(),
      credits_remaining: lot.creditsRemaining.toNumber(),
      test_only: lot.testOnly,
      expires_at: lot.expiresAt.toISOString(),
      created_at: lot.createdAt.toISOString(),
    }));
  }

  async ledger(ctx: WorkspaceContext, query: LedgerQuery): Promise<Page<LedgerEntryResponse>> {
    const rows = await withWorkspace(ctx, (db) =>
      db.creditLedger.findMany({
        ...cursorArgs(query),
        where: { tenantId: ctx.workspaceId, ...(query.reason ? { reason: query.reason } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    );
    const page = toPage(rows, query);
    return {
      next_cursor: page.next_cursor,
      items: page.items.map(ledgerEntry),
    };
  }

  /**
   * `POST /wallet/ledger/export` (QA-080, D5 "Export CSV") — the credit history, newest
   * first, narrowed by reason like the list, as CSV. Streamed in batches like the call
   * export: each batch is its own short `withWorkspace` (no connection held for the whole
   * download, ADR 0006), resumed by keyset on the list's own order (`created_at`, `id`),
   * capped at `LEDGER_EXPORT_MAX_ROWS`. Also the `credit_history.csv` of the D6 data export.
   */
  async *exportLedgerCsv(ctx: WorkspaceContext, body: LedgerExportRequest): AsyncGenerator<string> {
    yield ledgerCsvHeader();
    const where: Prisma.CreditLedgerWhereInput = { tenantId: ctx.workspaceId, ...(body.reason ? { reason: body.reason } : {}) };
    let position: { id: string; createdAt: Date } | null = null;
    let written = 0;
    while (written < LEDGER_EXPORT_MAX_ROWS) {
      const take = Math.min(LEDGER_EXPORT_BATCH, LEDGER_EXPORT_MAX_ROWS - written);
      const after: Prisma.CreditLedgerWhereInput | null = position
        ? { OR: [{ createdAt: { lt: position.createdAt } }, { createdAt: position.createdAt, id: { lt: position.id } }] }
        : null;
      const rows: Prisma.CreditLedgerGetPayload<object>[] = await withWorkspace(ctx, (db) =>
        db.creditLedger.findMany({
          where: after ? { AND: [where, after] } : where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take,
        }),
      );
      for (const row of rows) yield ledgerCsvRow(ledgerEntry(row));
      written += rows.length;
      if (rows.length < take) return;
      const last = rows[rows.length - 1]!;
      position = { id: last.id, createdAt: last.createdAt };
    }
  }
}

function ledgerEntry(row: {
  id: string;
  delta: Prisma.Decimal;
  balanceAfter: Prisma.Decimal;
  reason: LedgerReason;
  refType: string | null;
  refId: string | null;
  createdAt: Date;
}): LedgerEntryResponse {
  return {
    id: row.id,
    delta: row.delta.toNumber(),
    balance_after: row.balanceAfter.toNumber(),
    reason: row.reason,
    ref_type: row.refType,
    ref_id: row.refId,
    created_at: row.createdAt.toISOString(),
  };
}

/**
 * The ledger operations available inside one locked wallet transaction. Constructed only
 * by `WalletService.withWallet`; never hold one past the callback.
 */
export class WalletTx {
  constructor(
    private readonly service: WalletService,
    private readonly tx: Tx,
    readonly workspaceId: string,
    private readonly writes: LedgerWrite[],
  ) {}

  async grant(input: GrantInput): Promise<LedgerWrite> {
    const credits = roundCredits(input.credits);
    if (credits <= 0) throw new Error(`grant needs a positive amount, got ${input.credits}`);

    // Before the overdraft settles against this lot, so lapsed credits are gone from the
    // balance the settlement is measured against rather than paid back out of a new pack.
    await this.sweepExpired();
    const before = await this.balanceInTx();
    const after = roundCredits(before + credits);
    // An overdraft is always on the spendable side (trial lots are never overdrawn), so that
    // is the figure a new paid lot settles against. A trial lot settles nothing: it cannot
    // pay off what a real call or a rental left owing (ADR 0059).
    const owed = input.testOnly ? 0 : await this.spendableInTx();

    const lot = await this.tx.creditLot.create({
      data: {
        tenantId: this.workspaceId,
        purchaseId: input.purchaseId,
        creditsTotal: credits,
        creditsRemaining: lotRemainingAfterSettling(credits, owed),
        expiresAt: input.expiresAt,
        policyVersion: input.policyVersion,
        testOnly: input.testOnly === true,
      },
    });
    const row = await this.tx.creditLedger.create({
      data: {
        tenantId: this.workspaceId,
        delta: credits,
        balanceAfter: after,
        reason: input.reason,
        refType: input.refType,
        refId: input.refId,
        lotId: lot.id,
      },
    });
    return this.record(row, false);
  }

  async debit(input: DebitInput): Promise<LedgerWrite> {
    const credits = roundCredits(input.credits);
    if (credits <= 0) throw new Error(`debit needs a positive amount, got ${input.credits}`);

    if (input.reason === 'call' || input.reason === 'transfer') {
      if (!input.refId) throw new Error(`a ${input.reason} debit needs the call id as ref_id`);
      const existing = await this.tx.creditLedger.findFirst({ where: { tenantId: this.workspaceId, reason: input.reason, refId: input.refId } });
      if (existing) return this.record(existing, true);
    }
    // D7 §5.3: a rental period is debited once, keyed `<number id>:<period>`. Same shape as
    // the call guarantee — pre-check for the common replay, `credit_ledger_rental_debit_once_idx`
    // for the race.
    const rentalPeriod = input.reason === 'rental' && input.refType === RENTAL_REF_TYPE;
    if (rentalPeriod) {
      if (!input.refId) throw new Error('a rental debit needs <number id>:<period> as ref_id');
      const existing = await this.tx.creditLedger.findFirst({ where: { tenantId: this.workspaceId, reason: 'rental', refType: RENTAL_REF_TYPE, refId: input.refId } });
      if (existing) return this.record(existing, true);
    }
    // D13 SA9: a refund reverses a purchase's credits once per refund row. The staff path
    // retries a refund whose Stripe call succeeded but whose ledger write did not, so the
    // second write must find the first (same `ref_id`, under the same wallet lock).
    if (input.reason === 'refund') {
      if (!input.refId) throw new Error('a refund debit needs the refund id as ref_id');
      const existing = await this.tx.creditLedger.findFirst({ where: { tenantId: this.workspaceId, reason: 'refund', refType: REFUND_REF_TYPE, refId: input.refId } });
      if (existing) return this.record(existing, true);
    }

    // FIFO below only sees lots that are still live, so anything already lapsed has to be
    // written off first — otherwise this debit overdraws past it and the credit-expiry job
    // later writes the same credits off again, charging them twice.
    const now = new Date();
    await this.sweepExpired(now);

    const before = await this.balanceInTx();
    const after = roundCredits(before - credits);

    const openLots = await this.tx.creditLot.findMany({
      where: { tenantId: this.workspaceId, creditsRemaining: { gt: 0 }, expiresAt: { gt: now } },
      orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, creditsRemaining: true, testOnly: true },
    });
    // ADR 0059: trial lots pay for a browser test call and nothing else. What a paid-only
    // debit cannot cover is the overdraft, exactly as when no lot was left at all.
    const { draws } = allocateFifo(
      drawableLots(
        openLots.map((l) => ({ id: l.id, remaining: l.creditsRemaining.toNumber(), testOnly: l.testOnly })),
        debitPool(input),
      ),
      credits,
    );
    for (const draw of draws) {
      await this.tx.creditLot.update({
        where: { id: draw.id },
        data: { creditsRemaining: { decrement: draw.take } },
      });
    }

    try {
      const row = await this.tx.creditLedger.create({
        data: {
          tenantId: this.workspaceId,
          delta: -credits,
          balanceAfter: after,
          reason: input.reason,
          refType: input.refType,
          refId: input.refId,
          lotId: draws[0]?.id,
        },
      });
      return this.record(row, false);
    } catch (error) {
      // Lost the race the pre-check exists to avoid: the index held. The transaction is
      // now aborted, so the lot decrements above roll back with it.
      if (input.reason === 'call' && isDuplicateCallDebit(error)) {
        throw new DuplicateCallDebit(input.refId ?? '');
      }
      if (input.reason === 'transfer' && isDuplicateTransferDebit(error)) {
        throw new DuplicateTransferDebit(input.refId ?? '');
      }
      if (rentalPeriod && isDuplicateRentalDebit(error)) {
        throw new DuplicateRentalDebit(input.refId ?? '');
      }
      throw error;
    }
  }

  /**
   * Writes off every lot already past `expires_at` (§13.11). Both the credit-expiry job
   * and every grant or debit run this first, so the lots FIFO can draw from are exactly
   * the lots the balance still counts. Idempotent: a swept lot is at 0 and drops out of
   * the filter, so the job that follows finds nothing left to do.
   */
  async sweepExpired(now = new Date()): Promise<LedgerWrite[]> {
    const lapsed = await this.tx.creditLot.findMany({
      where: { tenantId: this.workspaceId, expiresAt: { lte: now }, creditsRemaining: { gt: 0 } },
      orderBy: [{ expiresAt: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, creditsRemaining: true },
    });
    const out: LedgerWrite[] = [];
    for (const lot of lapsed) {
      out.push(await this.expireLot(lot.id, lot.creditsRemaining.toNumber()));
    }
    return out;
  }

  /** One lot's leftover becomes an `expiry` row. */
  async expireLot(lotId: string, remaining: number): Promise<LedgerWrite> {
    const credits = roundCredits(remaining);
    const before = await this.balanceInTx();
    await this.tx.creditLot.update({ where: { id: lotId }, data: { creditsRemaining: 0 } });
    const row = await this.tx.creditLedger.create({
      data: {
        tenantId: this.workspaceId,
        delta: -credits,
        balanceAfter: roundCredits(before - credits),
        reason: 'expiry',
        refType: 'lot',
        refId: lotId,
        lotId,
      },
    });
    return this.record(row, false);
  }

  /** Σ delta inside the locked transaction: the **total**, trial credits included. For a ledger row's `balance_after`. */
  balanceInTx(): Promise<number> {
    return this.service['sumLedger'](this.tx, this.workspaceId);
  }

  /**
   * The spendable balance inside the locked transaction (ADR 0059): the total without the
   * live trial credits. What a rental, or any other charge decided here, may count on.
   */
  spendableInTx(): Promise<number> {
    return this.service['spendable'](this.tx, this.workspaceId);
  }

  private record(row: { id: string; delta: Prisma.Decimal; balanceAfter: Prisma.Decimal; reason: LedgerReason; refId: string | null; lotId: string | null }, duplicate: boolean): LedgerWrite {
    const write: LedgerWrite = {
      id: row.id,
      delta: row.delta.toNumber(),
      balance_after: row.balanceAfter.toNumber(),
      reason: row.reason,
      ref_id: row.refId,
      lot_id: row.lotId,
      duplicate,
    };
    this.writes.push(write);
    return write;
  }
}

/** Which lots a debit may draw (ADR 0059). Only a browser test call reaches the trial lots; staff may take back anything. */
function debitPool(input: DebitInput): DebitPool {
  if (input.reason === 'adjustment') return 'any';
  return input.reason === 'call' && input.browserTest === true ? 'test_call' : 'paid';
}

/** Credits in the workspace's live trial lots, on whichever connection the caller holds. */
async function liveTestCredits(db: Pick<Tx, 'creditLot'>, workspaceId: string): Promise<number> {
  const agg = await db.creditLot.aggregate({
    where: { tenantId: workspaceId, testOnly: true, creditsRemaining: { gt: 0 }, expiresAt: { gt: new Date() } },
    _sum: { creditsRemaining: true },
  });
  return roundCredits(agg._sum.creditsRemaining?.toNumber() ?? 0);
}

/** Thrown only when two `call_ended` for one call race past the pre-check; the caller treats it as a no-op. */
export class DuplicateCallDebit extends Error {
  constructor(readonly callId: string) {
    super(`call ${callId} is already debited`);
  }
}

/** Two settlements of one transferred leg racing past the pre-check; the loser reads what the winner wrote. */
export class DuplicateTransferDebit extends Error {
  constructor(readonly callId: string) {
    super(`transfer leg of ${callId} is already debited`);
  }
}

/** `ref_type` of a D16 transferred-leg debit; `ref_id` is the call id. */
export const TRANSFER_REF_TYPE = 'call_transfer';

/** `ref_type` of a §5.3 monthly rental debit; `ref_id` is `<number id>:<period ISO>`. */
export const RENTAL_REF_TYPE = 'number_rental';

/** `ref_type` of a D13 refund reversal; `ref_id` is the `refunds.id`. */
export const REFUND_REF_TYPE = 'refund';

/** Two number-rental runs racing on one period; the loser treats it as already charged. */
export class DuplicateRentalDebit extends Error {
  constructor(readonly refId: string) {
    super(`rental ${refId} is already debited`);
  }
}

/**
 * Serialises wallet writes per workspace for the rest of the transaction. `hashtext` maps
 * the uuid to an int4; collisions between two workspaces only cost a moment of waiting,
 * never correctness.
 */
async function lockWallet(tx: Tx, workspaceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wallet:' + workspaceId}))`;
}

/** The trial programme of `trial_grants.program`. One automatic grant per person in it. */
export const SIGNUP_TRIAL = 'signup';

/**
 * Claims `userId`'s one signup trial for `workspaceId` (ADR 0057). Answers the new
 * `trial_grants` id, or null when the person already had a trial. Never a check-then-write:
 * the INSERT's `ON CONFLICT DO NOTHING` on `trial_grants_user_program_key` is the decision, so
 * a concurrent claim for the same person waits for this transaction and then claims nothing,
 * and a rollback here leaves the person eligible.
 *
 * A trial given before the table existed counts as theirs (`legacyTrialOf`): it is recorded
 * as a `backfill` grant and nothing is claimed.
 */
export async function claimTrial(tx: Tx, userId: string, workspaceId: string, credits: number): Promise<string | null> {
  const held = await tx.trialGrant.findUnique({ where: { userId_program: { userId, program: SIGNUP_TRIAL } }, select: { id: true } });
  if (held) return null;

  const legacy = await legacyTrialOf(tx, userId);
  if (legacy) {
    await tx.$executeRaw`
      INSERT INTO trial_grants (user_id, program, tenant_id, credits, source, created_at)
      VALUES (${userId}::uuid, ${SIGNUP_TRIAL}, ${legacy.tenant_id}::uuid, ${legacy.delta}, 'backfill', ${legacy.created_at})
      ON CONFLICT (user_id, program) DO NOTHING`;
    return null;
  }

  const claimed = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO trial_grants (user_id, program, tenant_id, credits, source)
    VALUES (${userId}::uuid, ${SIGNUP_TRIAL}, ${workspaceId}::uuid, ${credits}, 'workspace_created')
    ON CONFLICT (user_id, program) DO NOTHING
    RETURNING id`;
  return claimed[0]?.id ?? null;
}

/**
 * The person's earliest trial from before `trial_grants` existed: a ledger `trial` row not
 * written from a grant, in a workspace they created (`audit_log` `workspace.created`).
 *
 * Owning such a workspace counts only when no creator is on record for it. The migration
 * marked every owner as of the deploy; from then on, someone made owner of another
 * person's old workspace did not receive its trial and keeps their own (ADR 0057). A
 * workspace the previous image created between the migration and the restart has its
 * creator's audit row, which is what this is for.
 */
async function legacyTrialOf(db: TrialReader, userId: string): Promise<{ tenant_id: string; delta: Prisma.Decimal; created_at: Date } | null> {
  const rows = await db.$queryRaw<{ tenant_id: string; delta: Prisma.Decimal; created_at: Date }[]>`
    SELECT l.tenant_id, l.delta, l.created_at
    FROM credit_ledger l
    WHERE l.reason = 'trial'
      AND l.ref_type IS DISTINCT FROM 'trial_grant'
      AND l.tenant_id IN (
        SELECT a.tenant_id FROM audit_log a WHERE a.actor_user_id = ${userId}::uuid AND a.action = 'workspace.created'
        UNION
        SELECT m.tenant_id FROM memberships m
        WHERE m.user_id = ${userId}::uuid AND m.role = 'owner'
          AND NOT EXISTS (
            SELECT 1 FROM audit_log c
            WHERE c.tenant_id = m.tenant_id AND c.action = 'workspace.created' AND c.actor_user_id IS NOT NULL
          )
      )
    ORDER BY l.created_at
    LIMIT 1`;
  return rows[0] ?? null;
}

type TrialReader = Pick<Tx, 'trialGrant' | '$queryRaw'>;

/**
 * Whether `userId`'s next workspace would be given the signup trial: the read `claimTrial`
 * decides on, without claiming. For what a screen says; the claim itself is the decision.
 */
export async function trialAvailable(db: TrialReader, userId: string): Promise<boolean> {
  const held = await db.trialGrant.findUnique({ where: { userId_program: { userId, program: SIGNUP_TRIAL } }, select: { id: true } });
  if (held) return false;
  return (await legacyTrialOf(db, userId)) === null;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/** Calendar months, clamped at month end (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date: Date, months: number): Date {
  const out = new Date(date.getTime());
  const day = out.getUTCDate();
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, lastDay));
  return out;
}

function parseAutoTopup(value: unknown): AutoTopup | null {
  if (!value) return null;
  const parsed = autoTopupSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

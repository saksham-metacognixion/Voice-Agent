import type { AutoTopupRequest, CreditLotResponse, LedgerEntryResponse, LedgerReason } from '@portal/schemas';
import { callPath } from '../routes';
import type { ActivityPoint } from './activity-series';

export type BalanceTone = 'ok' | 'warning' | 'danger';

/**
 * §7.2: the pill "turns amber < 20 % of last pack, red at ≤ 0". Before the first
 * purchase there is no pack to be a percentage of; the trial falls back to a flat
 * 20 credits, which is what the pill showed before D11.
 */
export function balanceTone(balance: number, lastPackCredits: number | null | undefined): BalanceTone {
  if (balance <= 0) return 'danger';
  const threshold = lastPackCredits && lastPackCredits > 0 ? lastPackCredits * 0.2 : 20;
  return balance < threshold ? 'warning' : 'ok';
}

type WalletFigures = { balance: number; test_credits?: number | null; last_pack_credits?: number | null };

/**
 * Credits that can pay for a number, its rental and real calls (ADR 0059): the balance
 * without the free-trial credits, which are for browser test calls only.
 */
export function spendableCredits(wallet: WalletFigures): number {
  const test = Number.isFinite(wallet.test_credits) ? Math.max(0, Number(wallet.test_credits)) : 0;
  return Math.round((wallet.balance - test) * 100) / 100;
}

/**
 * The figure the "running low" and "out of credits" colours are judged on. Once a pack has
 * been bought it is the spendable balance, so leftover trial credits do not make an empty
 * wallet look funded; before that the trial is all the workspace has.
 */
export function toneBalance(wallet: WalletFigures): number {
  return wallet.last_pack_credits ? spendableCredits(wallet) : wallet.balance;
}

/** Which note, if any, explains the trial credits inside the balance shown. */
export function testCreditsNote(wallet: WalletFigures): { kind: 'all' | 'part'; credits: number } | null {
  const test = Math.round((wallet.balance - spendableCredits(wallet)) * 100) / 100;
  if (test <= 0) return null;
  return { kind: test >= wallet.balance ? 'all' : 'part', credits: test };
}

/** D5 "Expiring soon": open lots whose expiry falls within `days` (spec p. 38: 60), soonest first. */
export function expiringSoon(lots: CreditLotResponse[], now: Date, days = 60): CreditLotResponse[] {
  const horizon = now.getTime() + days * 24 * 60 * 60 * 1000;
  return lots
    .filter((lot) => {
      const at = new Date(lot.expires_at).getTime();
      return lot.credits_remaining > 0 && Number.isFinite(at) && at >= now.getTime() && at <= horizon;
    })
    .sort((a, b) => new Date(a.expires_at).getTime() - new Date(b.expires_at).getTime());
}

/** The figure line over the D5 chart: "412 cr used · 13.7/day". */
export function usageSummary(points: ActivityPoint[]): { total: number; perDay: number } {
  const total = points.reduce((sum, p) => sum + p.credits, 0);
  return { total: Math.round(total * 100) / 100, perDay: points.length ? Math.round((total / points.length) * 10) / 10 : 0 };
}

/** Ledger reasons in the order the D5 filter lists them. */
export const LEDGER_REASONS: LedgerReason[] = ['call', 'transfer', 'purchase', 'topup', 'rental', 'kb', 'trial', 'adjustment', 'refund', 'expiry'];

/**
 * D5 keeps the ledger's reason filter in the URL (`?reason=`, QA-080) like D2 keeps its
 * filters: a reload, a pasted link or the back button shows the same history. Anything
 * that is not a reason the filter offers reads as "everything".
 */
export function ledgerReasonParam(value: string | null | undefined): LedgerReason | null {
  return value && (LEDGER_REASONS as string[]).includes(value) ? (value as LedgerReason) : null;
}

/** A call row links to its D2 detail (spec p. 38); nothing else has a customer page. */
export function ledgerLink(entry: Pick<LedgerEntryResponse, 'reason' | 'ref_id'>): string | null {
  // D16: a transferred leg is a call's second ledger row, keyed on the same call id.
  return (entry.reason === 'call' || entry.reason === 'transfer') && entry.ref_id ? callPath(entry.ref_id) : null;
}

/**
 * The pack a link names (`/app/wallet/?pack=<id>`, the link staff send for a link-only
 * pack), or null for anything that is not a pack id. The API decides whether the pack
 * exists and may be bought; this only keeps junk out of the request.
 */
export function packLinkParam(value: string | null | undefined): string | null {
  return value && /^[a-z][a-z0-9_-]{1,31}$/.test(value) ? value : null;
}

/**
 * True when auto top-up is on and its saved pack is not among the packs on sale (`null` =
 * the list has not loaded, which says nothing). The API charges nothing for such a pack.
 */
export function autoTopupPackGone(current: { enabled: boolean; pack_id: string | null } | null | undefined, packIdsOnSale: readonly string[] | null): boolean {
  return Boolean(current?.enabled && current.pack_id && packIdsOnSale && !packIdsOnSale.includes(current.pack_id));
}

export interface AutoTopupDraft {
  enabled: boolean;
  packId: string | null;
  threshold: string;
}

/**
 * D5 auto top-up form → `PUT /wallet/auto-topup`, or the field that is wrong. Enabling
 * needs a pack and a threshold of at least 10 credits (spec p. 38, `autoTopupRequest`);
 * turning it off needs neither.
 */
export function autoTopupBody(draft: AutoTopupDraft): { ok: true; body: AutoTopupRequest } | { ok: false; field: 'pack' | 'threshold' } {
  if (!draft.enabled) return { ok: true, body: { enabled: false } };
  if (!draft.packId) return { ok: false, field: 'pack' };
  const threshold = Number(draft.threshold.trim());
  if (!draft.threshold.trim() || !Number.isFinite(threshold) || threshold < 10) return { ok: false, field: 'threshold' };
  return { ok: true, body: { enabled: true, pack_id: draft.packId, threshold } };
}

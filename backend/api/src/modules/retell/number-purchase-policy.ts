import { type AppEnv, resolveAppEnv } from '../../common/env';

/**
 * Whether this environment may buy a phone number on the voice platform right now.
 *
 * Every bought number is a monthly rental on the platform's invoice, and on 23 Dec 2026
 * seventeen dev, staging and test numbers had piled up there (about $34 a month), each
 * left behind by a go-live that nobody released. So outside prod a purchase needs a
 * person's approval that ends on its own: `NUMBER_PURCHASE_APPROVED_UNTIL`, an ISO
 * instant with its zone (`Z` or an offset) no more than `MAX_APPROVAL_DAYS` ahead. Unset,
 * unreadable, past or too far ahead = refused. Prod is never gated here: a customer's number is the product, paid
 * from their credits.
 *
 * Checked in `RetellGateway.createPhoneNumber`, the one call that buys, so a go-live,
 * `POST /numbers/buy`, a staff reprovision and a script are all covered. The same answer
 * is asked earlier (`RetellGateway.numberPurchaseApproval`) by the activation and by
 * `POST /numbers/buy`, so an expected refusal ends before a number row exists. The test
 * gateway does not buy and is not gated.
 */
export const MAX_APPROVAL_DAYS = 7;

export type NumberPurchaseApproval =
  | { allowed: true; until: Date | null }
  | { allowed: false; reason: 'not_approved' | 'approval_expired' | 'approval_unreadable' | 'approval_too_long' };

/** What the decision reads: the resolved environment and the approval's end as it was typed. */
export interface NumberPurchaseSetting {
  env: AppEnv;
  approvedUntil?: string;
}

export function numberPurchaseSetting(env: NodeJS.ProcessEnv = process.env): NumberPurchaseSetting {
  return { env: resolveAppEnv(env), approvedUntil: env.NUMBER_PURCHASE_APPROVED_UNTIL };
}

// A bare date would be read as UTC midnight and a time with no zone as the box's own clock,
// both easy to get hours or a day wrong: ask for the instant, zone included.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export function numberPurchaseApproval(setting: NumberPurchaseSetting = numberPurchaseSetting(), now: Date = new Date()): NumberPurchaseApproval {
  if (setting.env === 'prod') return { allowed: true, until: null };
  const raw = setting.approvedUntil?.trim();
  if (!raw) return { allowed: false, reason: 'not_approved' };
  if (!INSTANT.test(raw)) return { allowed: false, reason: 'approval_unreadable' };
  const until = new Date(raw);
  if (Number.isNaN(until.getTime())) return { allowed: false, reason: 'approval_unreadable' };
  if (until.getTime() <= now.getTime()) return { allowed: false, reason: 'approval_expired' };
  if (until.getTime() - now.getTime() > MAX_APPROVAL_DAYS * 24 * 60 * 60 * 1000) return { allowed: false, reason: 'approval_too_long' };
  return { allowed: true, until };
}

/** Thrown by the gateway before it asks the platform for a number it may not buy. */
export class NumberPurchaseNotApproved extends Error {
  constructor(readonly reason: Exclude<NumberPurchaseApproval, { allowed: true }>['reason']) {
    super(`buying a phone number is not approved in this environment (${reason}); set NUMBER_PURCHASE_APPROVED_UNTIL after approval`);
    this.name = 'NumberPurchaseNotApproved';
  }
}

export function assertNumberPurchaseApproved(setting: NumberPurchaseSetting = numberPurchaseSetting(), now: Date = new Date()): void {
  const approval = numberPurchaseApproval(setting, now);
  if (!approval.allowed) throw new NumberPurchaseNotApproved(approval.reason);
}

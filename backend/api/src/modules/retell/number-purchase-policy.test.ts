import { describe, expect, it } from 'vitest';
import { NumberPurchaseNotApproved, assertNumberPurchaseApproved, numberPurchaseApproval, numberPurchaseSetting } from './number-purchase-policy';

const now = new Date('2026-12-23T12:00:00Z');
const env = (vars: Record<string, string>) => numberPurchaseSetting(vars as NodeJS.ProcessEnv);

describe('numberPurchaseApproval', () => {
  it('never gates prod, approval or not', () => {
    expect(numberPurchaseApproval(env({ APP_ENV: 'prod' }), now)).toEqual({ allowed: true, until: null });
  });

  it('refuses dev, ci and staging without an approval', () => {
    for (const APP_ENV of ['dev', 'ci', 'staging']) {
      expect(numberPurchaseApproval(env({ APP_ENV }), now)).toEqual({ allowed: false, reason: 'not_approved' });
    }
  });

  it('allows a non-prod purchase while the approval runs', () => {
    expect(numberPurchaseApproval(env({ APP_ENV: 'staging', NUMBER_PURCHASE_APPROVED_UNTIL: '2026-12-23T18:00:00Z' }), now)).toEqual({
      allowed: true,
      until: new Date('2026-12-23T18:00:00Z'),
    });
  });

  it('refuses once the approval has passed', () => {
    expect(numberPurchaseApproval(env({ APP_ENV: 'dev', NUMBER_PURCHASE_APPROVED_UNTIL: '2026-12-23T11:59:59Z' }), now)).toEqual({ allowed: false, reason: 'approval_expired' });
  });

  it('refuses a bare date and text it cannot read', () => {
    expect(numberPurchaseApproval(env({ APP_ENV: 'dev', NUMBER_PURCHASE_APPROVED_UNTIL: '2026-12-24' }), now)).toEqual({ allowed: false, reason: 'approval_unreadable' });
    expect(numberPurchaseApproval(env({ APP_ENV: 'dev', NUMBER_PURCHASE_APPROVED_UNTIL: 'tomorrow' }), now)).toEqual({ allowed: false, reason: 'approval_unreadable' });
  });

  it('refuses a time with no zone, which would be read on the box’s own clock', () => {
    for (const value of ['2026-12-24T18:00', '2026-12-24T18:00:00', '2026-12-24T18:00:00.000']) {
      expect(numberPurchaseApproval(env({ APP_ENV: 'dev', NUMBER_PURCHASE_APPROVED_UNTIL: value }), now)).toEqual({ allowed: false, reason: 'approval_unreadable' });
    }
  });

  it('reads an offset as the instant it names', () => {
    expect(numberPurchaseApproval(env({ APP_ENV: 'dev', NUMBER_PURCHASE_APPROVED_UNTIL: '2026-12-23T18:00+05:30' }), now)).toEqual({
      allowed: true,
      until: new Date('2026-12-23T12:30:00Z'),
    });
    expect(numberPurchaseApproval(env({ APP_ENV: 'dev', NUMBER_PURCHASE_APPROVED_UNTIL: '2026-12-23T17:00:00+05:30' }), now)).toEqual({ allowed: false, reason: 'approval_expired' });
  });

  it('refuses an approval more than seven days ahead', () => {
    expect(numberPurchaseApproval(env({ APP_ENV: 'staging', NUMBER_PURCHASE_APPROVED_UNTIL: '2026-12-30T12:00:00Z' }), now).allowed).toBe(true);
    expect(numberPurchaseApproval(env({ APP_ENV: 'staging', NUMBER_PURCHASE_APPROVED_UNTIL: '2026-12-30T12:00:01Z' }), now)).toEqual({ allowed: false, reason: 'approval_too_long' });
  });

  it('treats an unset APP_ENV as prod, as every other gate does', () => {
    expect(numberPurchaseApproval(env({}), now).allowed).toBe(true);
  });
});

describe('assertNumberPurchaseApproved', () => {
  it('throws the typed refusal with its reason', () => {
    expect(() => assertNumberPurchaseApproved(env({ APP_ENV: 'staging' }), now)).toThrow(NumberPurchaseNotApproved);
    try {
      assertNumberPurchaseApproved(env({ APP_ENV: 'staging' }), now);
    } catch (error) {
      expect((error as NumberPurchaseNotApproved).reason).toBe('not_approved');
    }
  });
});

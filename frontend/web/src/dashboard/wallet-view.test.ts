import { describe, expect, it } from 'vitest';
import { LEDGER_REASONS, autoTopupBody, autoTopupPackGone, balanceTone, expiringSoon, ledgerLink, ledgerReasonParam, packLinkParam, spendableCredits, testCreditsNote, toneBalance, usageSummary } from './wallet-view';

describe('balanceTone (§7.2)', () => {
  it('is amber under 20 % of the last pack and red at or below zero', () => {
    expect(balanceTone(120, 500)).toBe('ok');
    expect(balanceTone(99.99, 500)).toBe('warning');
    expect(balanceTone(0, 500)).toBe('danger');
    expect(balanceTone(-4, 500)).toBe('danger');
  });

  it('falls back to 20 credits before the first pack', () => {
    expect(balanceTone(20, null)).toBe('ok');
    expect(balanceTone(19.5, null)).toBe('warning');
  });
});

describe('expiringSoon', () => {
  const now = new Date('2026-09-25T12:00:00Z');
  const lot = (id: string, expires: string, remaining = 10) => ({ id, purchase_id: null, credits_total: 100, credits_remaining: remaining, test_only: false, expires_at: expires, created_at: '2025-10-01T00:00:00Z' });

  it('keeps open lots expiring within 60 days, soonest first', () => {
    const out = expiringSoon([lot('late', '2026-11-20T00:00:00Z'), lot('soon', '2026-10-01T00:00:00Z'), lot('far', '2027-03-01T00:00:00Z'), lot('spent', '2026-10-02T00:00:00Z', 0), lot('past', '2026-09-01T00:00:00Z')], now);
    expect(out.map((l) => l.id)).toEqual(['soon', 'late']);
  });
});

describe('usageSummary', () => {
  it('totals the credits and averages per day of the window', () => {
    const points = [0, 3, 0, 1.2].map((credits, i) => ({ date: `2026-09-0${i + 1}`, calls: 0, missed: 0, minutes: 0, credits }));
    expect(usageSummary(points)).toEqual({ total: 4.2, perDay: 1.1 });
    expect(usageSummary([])).toEqual({ total: 0, perDay: 0 });
  });
});

describe('ledgerReasonParam (QA-080)', () => {
  it('reads every reason the filter offers', () => {
    for (const reason of LEDGER_REASONS) expect(ledgerReasonParam(reason)).toBe(reason);
  });
  it('reads anything else as everything', () => {
    expect(ledgerReasonParam(null)).toBeNull();
    expect(ledgerReasonParam('')).toBeNull();
    expect(ledgerReasonParam('all')).toBeNull();
    expect(ledgerReasonParam('CALL')).toBeNull();
    expect(ledgerReasonParam('constructor')).toBeNull();
  });
});

describe('ledgerLink', () => {
  it('links a call debit to its D2 detail and nothing else', () => {
    expect(ledgerLink({ reason: 'call', ref_id: 'call_abc' })).toBe('/app/calls/?call=call_abc');
    expect(ledgerLink({ reason: 'transfer', ref_id: 'call_abc' })).toBe('/app/calls/?call=call_abc');
    expect(ledgerLink({ reason: 'rental', ref_id: 'n1:2026-09-01' })).toBeNull();
    expect(ledgerLink({ reason: 'call', ref_id: null })).toBeNull();
  });
});

describe('autoTopupBody', () => {
  it('turns off with nothing else', () => {
    expect(autoTopupBody({ enabled: false, packId: null, threshold: '' })).toEqual({ ok: true, body: { enabled: false } });
  });

  it('needs a pack and a threshold of at least 10 to turn on', () => {
    expect(autoTopupBody({ enabled: true, packId: null, threshold: '50' })).toEqual({ ok: false, field: 'pack' });
    expect(autoTopupBody({ enabled: true, packId: 'growth', threshold: '9' })).toEqual({ ok: false, field: 'threshold' });
    expect(autoTopupBody({ enabled: true, packId: 'growth', threshold: 'abc' })).toEqual({ ok: false, field: 'threshold' });
    expect(autoTopupBody({ enabled: true, packId: 'growth', threshold: ' ' })).toEqual({ ok: false, field: 'threshold' });
    expect(autoTopupBody({ enabled: true, packId: 'growth', threshold: '50' })).toEqual({ ok: true, body: { enabled: true, pack_id: 'growth', threshold: 50 } });
  });
});

describe('packLinkParam (the link staff send for a link-only pack)', () => {
  it('reads a pack id from ?pack=', () => {
    expect(packLinkParam('scale')).toBe('scale');
    expect(packLinkParam('qa_pack-2')).toBe('qa_pack-2');
  });

  it('reads anything that is not a pack id as no link', () => {
    for (const junk of [null, undefined, '', 'Scale', '9lives', 'a', 'pack with spaces', '../wallet', '<script>', 'x'.repeat(33)]) expect(packLinkParam(junk)).toBeNull();
  });
});

describe('autoTopupPackGone (staff retired the saved pack)', () => {
  const on = { enabled: true, pack_id: 'starter' };

  it('is true only when auto top-up is on and its pack is not on sale', () => {
    expect(autoTopupPackGone(on, ['growth', 'scale'])).toBe(true);
    expect(autoTopupPackGone(on, ['starter', 'growth'])).toBe(false);
    expect(autoTopupPackGone({ enabled: false, pack_id: 'starter' }, ['growth'])).toBe(false);
    expect(autoTopupPackGone({ enabled: true, pack_id: null }, ['growth'])).toBe(false);
    expect(autoTopupPackGone(null, ['growth'])).toBe(false);
  });

  it('says nothing while the pack list has not loaded', () => {
    expect(autoTopupPackGone(on, null)).toBe(false);
  });
});

describe('free-trial credits inside a balance (ADR 0059)', () => {
  it('spendable credits are the balance without the trial credits', () => {
    expect(spendableCredits({ balance: 170, test_credits: 20 })).toBe(150);
    expect(spendableCredits({ balance: 14, test_credits: 20 })).toBe(-6);
    expect(spendableCredits({ balance: 150 })).toBe(150);
    expect(spendableCredits({ balance: 150, test_credits: null })).toBe(150);
  });

  it('a trial workspace is judged on its whole balance, a paid one on what real calls can spend', () => {
    expect(toneBalance({ balance: 20, test_credits: 20, last_pack_credits: null })).toBe(20);
    expect(toneBalance({ balance: 20, test_credits: 20, last_pack_credits: 150 })).toBe(0);
    expect(toneBalance({ balance: 170, test_credits: 20, last_pack_credits: 150 })).toBe(150);
  });

  it('names the trial credits only while some are left', () => {
    expect(testCreditsNote({ balance: 20, test_credits: 20 })).toEqual({ kind: 'all', credits: 20 });
    expect(testCreditsNote({ balance: 167.5, test_credits: 17.5 })).toEqual({ kind: 'part', credits: 17.5 });
    expect(testCreditsNote({ balance: 150, test_credits: 0 })).toBeNull();
    expect(testCreditsNote({ balance: 150 })).toBeNull();
  });
});

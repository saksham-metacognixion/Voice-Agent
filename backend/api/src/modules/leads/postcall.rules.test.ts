import type { JudgedStageDecision, LeadField } from '@portal/schemas';
import { describe, expect, it } from 'vitest';
import { callSkipped, conversationHappened, heldDecision, mergeCallFields, otherParty } from './postcall.rules';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const call = { isTest: false, channel: 'phone', status: 'analyzed', purgedAt: null, leadProcessedAt: null };
const field = (over: Partial<LeadField>): LeadField => ({ value: 'x', origin: 'manual', confidence: null, confirmed: true, call_id: null, updated_at: NOW.toISOString(), ...over });
const update = (key: string, value: string, confidence: number, confirmed = true) => ({ key, value, confidence, evidence: 'said so on the call', confirmed });

const decision = (over: Partial<JudgedStageDecision>): JudgedStageDecision => ({
  outcome: 'apply',
  decision: 'advance',
  to_stage_id: '11111111-1111-4111-8111-111111111111',
  skipped_stage_ids: [],
  lost_reason: null,
  stuck_blocker: null,
  confidence: 0.9,
  evidence: ['we have the budget'],
  reason: '',
  adjustments: [],
  ...over,
});

describe('callSkipped (CRM §9.1)', () => {
  it('takes a real phone call that has not been processed', () => {
    expect(callSkipped(call)).toBeNull();
  });

  it('leaves a test call, a browser call, a declined call, a purged call and a processed one alone', () => {
    expect(callSkipped(null)).toBe('no_call');
    expect(callSkipped({ ...call, isTest: true })).toBe('test');
    expect(callSkipped({ ...call, channel: 'web' })).toBe('not_phone');
    expect(callSkipped({ ...call, status: 'declined' })).toBe('declined');
    expect(callSkipped({ ...call, purgedAt: NOW })).toBe('purged');
    expect(callSkipped({ ...call, leadProcessedAt: NOW })).toBe('processed');
  });
});

describe('conversationHappened (CRM §9.3)', () => {
  it('needs a turn of the caller', () => {
    expect(conversationHappened('Agent: Thank you for calling Maple Dental.\nUser: Hi, I would like a quote.')).toBe(true);
  });

  it('is false for no transcript, the greeting alone, and a caller turn with nothing in it', () => {
    expect(conversationHappened(null)).toBe(false);
    expect(conversationHappened('')).toBe(false);
    expect(conversationHappened('Agent: Thank you for calling Maple Dental, this is Maya.\nAgent: Are you still there?')).toBe(false);
    expect(conversationHappened('Agent: Thank you for calling Maple Dental.\nUser: ')).toBe(false);
  });
});

describe('otherParty', () => {
  it('is the caller on an inbound call and the person rung on an outbound one', () => {
    expect(otherParty({ direction: 'inbound', fromNumber: '+14165550101', toNumber: '+16475550100' })).toBe('+14165550101');
    expect(otherParty({ direction: 'outbound', fromNumber: '+16475550100', toNumber: '+14165550101' })).toBe('+14165550101');
  });

  it('is nobody for a withheld or malformed caller ID', () => {
    expect(otherParty({ direction: 'inbound', fromNumber: null, toNumber: '+16475550100' })).toBeNull();
    expect(otherParty({ direction: 'inbound', fromNumber: 'anonymous', toNumber: '+16475550100' })).toBeNull();
    expect(otherParty({ direction: 'inbound', fromNumber: '4165550101', toNumber: '+16475550100' })).toBeNull();
  });
});

describe('mergeCallFields (CRM §9.3)', () => {
  it('writes a field the card does not have, marked as read from the call', () => {
    const { fields, written } = mergeCallFields({}, [update('budget', '25k', 0.9)], 'call_1', NOW);
    expect(written).toEqual(['budget']);
    expect(fields.budget).toEqual({ value: '25k', origin: 'call', confidence: 0.9, confirmed: true, call_id: 'call_1', updated_at: NOW.toISOString() });
  });

  it('never replaces a typed value with what a call suggested', () => {
    const { fields, written, kept } = mergeCallFields({ budget: field({ value: '30k' }) }, [update('budget', '25k', 0.95)], 'call_1', NOW);
    expect(written).toEqual([]);
    expect(kept).toEqual(['budget']);
    expect(fields.budget!.value).toBe('30k');
  });

  it('replaces a value from an earlier call only with one at least as sure', () => {
    const earlier = { budget: field({ value: '20k', origin: 'call', confidence: 0.7, confirmed: false }) };
    expect(mergeCallFields(earlier, [update('budget', '25k', 0.6, false)], 'call_2', NOW).written).toEqual([]);
    expect(mergeCallFields(earlier, [update('budget', '25k', 0.9)], 'call_2', NOW).fields.budget!.value).toBe('25k');
  });

  it('does not replace a confirmed value with an unconfirmed one', () => {
    const earlier = { budget: field({ value: '20k', origin: 'call', confidence: 0.85 }) };
    expect(mergeCallFields(earlier, [update('budget', '25k', 0.9, false)], 'call_2', NOW).written).toEqual([]);
  });

  it('fills a field the card holds empty, and leaves an equal value as it is', () => {
    expect(mergeCallFields({ budget: field({ value: null }) }, [update('budget', '25k', 0.5, false)], 'call_1', NOW).written).toEqual(['budget']);
    const same = mergeCallFields({ budget: field({ value: '25k' }) }, [update('budget', '25k', 1)], 'call_1', NOW);
    expect(same.written).toEqual([]);
    expect(same.kept).toEqual([]);
  });
});

describe('heldDecision (ADR 0053 §16)', () => {
  it('holds a move for a person while auto-apply is off', () => {
    const { decision: held, held: wasHeld } = heldDecision(decision({}), false);
    expect(wasHeld).toBe(true);
    expect(held.outcome).toBe('review');
    expect(held.decision).toBe('advance');
  });

  it('lets it through when auto-apply is on', () => {
    expect(heldDecision(decision({}), true)).toEqual({ decision: decision({}), held: false });
  });

  it('never holds a do-not-call request', () => {
    const dnc = decision({ decision: 'lost', lost_reason: 'dnc', adjustments: [{ kind: 'dnc_requested', stage_id: null, fields: [] }] });
    expect(heldDecision(dnc, false)).toEqual({ decision: dnc, held: false });
  });

  it('changes nothing about a decision that was not going to be applied', () => {
    for (const outcome of ['review', 'nothing'] as const) {
      expect(heldDecision(decision({ outcome }), false).held).toBe(false);
    }
    expect(heldDecision(decision({ decision: 'stuck', to_stage_id: null }), false).held).toBe(false);
  });
});

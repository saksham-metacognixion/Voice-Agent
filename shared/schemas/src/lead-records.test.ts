import { describe, expect, it } from 'vitest';
import { createLeadRequest, leadDetail, leadsBulkRequest, leadsQuery, recordLeadConsentRequest, splitFullName, stageMove, updateLeadRequest, withdrawLeadConsentRequest } from './leads.js';
import { toLeadPhone } from './phone.js';

const F = 'f0000000-0000-4000-8000-000000000001';
const stage = (position: number, type: 'open' | 'won' | 'lost' = 'open', funnel_id = F, deleted = false) => ({ funnel_id, type, position, deleted });

describe('stageMove (CRM §5.5, C1)', () => {
  it('moves forward with nothing asked', () => {
    expect(stageMove({ status: 'open', stage: stage(1) }, stage(3), {})).toEqual({ ok: true, status: 'open', backward: false });
  });

  it('asks for a reason to move back, and lets the move through with one', () => {
    expect(stageMove({ status: 'open', stage: stage(3) }, stage(2), {})).toEqual({ ok: false, problem: 'reason_required' });
    expect(stageMove({ status: 'open', stage: stage(3) }, stage(2), { reason: '   ' })).toEqual({ ok: false, problem: 'reason_required' });
    expect(stageMove({ status: 'open', stage: stage(3) }, stage(2), { reason: 'Cancelled the visit' })).toEqual({ ok: true, status: 'open', backward: true });
  });

  it('asks for a lost reason before Lost, and sets the status', () => {
    expect(stageMove({ status: 'open', stage: stage(2) }, stage(6, 'lost'), {})).toEqual({ ok: false, problem: 'lost_reason_required' });
    expect(stageMove({ status: 'open', stage: stage(2) }, stage(6, 'lost'), { lost_reason: 'no_budget' })).toEqual({ ok: true, status: 'lost', backward: false });
  });

  it('sets won on the Won stage and reopens a closed lead moved to an open stage', () => {
    expect(stageMove({ status: 'open', stage: stage(2) }, stage(5, 'won'), {})).toMatchObject({ ok: true, status: 'won' });
    expect(stageMove({ status: 'lost', stage: stage(6, 'lost') }, stage(2), { reason: 'Called back' })).toMatchObject({ ok: true, status: 'open' });
    expect(stageMove({ status: 'won', stage: stage(5, 'won') }, stage(2), { reason: 'Refunded' })).toMatchObject({ ok: true, status: 'open' });
  });

  it('treats Lost to Won as a move back', () => {
    expect(stageMove({ status: 'lost', stage: stage(6, 'lost') }, stage(5, 'won'), {})).toEqual({ ok: false, problem: 'reason_required' });
  });

  it('keeps a parked lead parked between open stages', () => {
    expect(stageMove({ status: 'unreachable', stage: stage(1) }, stage(2), {})).toMatchObject({ ok: true, status: 'unreachable' });
    expect(stageMove({ status: 'bad_number', stage: stage(1) }, stage(6, 'lost'), { lost_reason: 'wrong_number' })).toMatchObject({ ok: true, status: 'lost' });
  });

  it('refuses another funnel and a deleted stage', () => {
    expect(stageMove({ status: 'open', stage: stage(1) }, stage(2, 'open', 'f0000000-0000-4000-8000-000000000002'), {})).toEqual({ ok: false, problem: 'other_funnel' });
    expect(stageMove({ status: 'open', stage: stage(1) }, stage(2, 'open', F, true), {})).toEqual({ ok: false, problem: 'stage_deleted' });
  });
});

describe('toLeadPhone (CRM §6.2)', () => {
  it('reads a national number in the workspace country and tells mobile from landline where it can', () => {
    expect(toLeadPhone('(416) 555-0101', 'CA')).toMatchObject({ e164: '+14165550101' });
    expect(toLeadPhone('07400 123456', 'GB')).toEqual({ e164: '+447400123456', type: 'mobile' });
    expect(toLeadPhone('020 7183 8750', 'GB')).toEqual({ e164: '+442071838750', type: 'landline' });
  });

  it('keeps a typed country code over the workspace country', () => {
    expect(toLeadPhone('+44 20 7183 8750', 'CA')?.e164).toBe('+442071838750');
    expect(toLeadPhone('0044 20 7183 8750', 'CA')?.e164).toBe('+442071838750');
  });

  it('refuses a fragment, letters, and a national number with no country to read it in', () => {
    expect(toLeadPhone('4512', 'CA')).toBeNull();
    expect(toLeadPhone('call me', 'CA')).toBeNull();
    expect(toLeadPhone('4165550101', null)).toBeNull();
  });
});

describe('lead requests', () => {
  it('splits a full name on the first space', () => {
    expect(splitFullName('Maria  de la Cruz')).toEqual({ first_name: 'Maria', last_name: 'de la Cruz' });
    expect(splitFullName('Cher')).toEqual({ first_name: 'Cher', last_name: null });
  });

  it('refuses consent details without a consent source', () => {
    expect(createLeadRequest.safeParse({ phone: '+14165550101', consent_at: '2026-12-01T10:00:00.000Z' }).success).toBe(false);
    expect(createLeadRequest.parse({ phone: '+14165550101' }).consent_source).toBe('none');
  });

  it('refuses an empty edit and a field key that is not a key', () => {
    expect(updateLeadRequest.safeParse({}).success).toBe(false);
    expect(updateLeadRequest.safeParse({ fields: { 'Budget Range': 'x' } }).success).toBe(false);
    expect(updateLeadRequest.parse({ fields: { budget: null } }).fields).toEqual({ budget: null });
  });

  it('reads query flags as text, never "false" as true', () => {
    expect(leadsQuery.parse({ stuck: 'false' }).stuck).toBe(false);
    expect(leadsQuery.parse({ owner: 'none' }).owner).toBe('none');
    expect(leadsQuery.safeParse({ owner: 'someone' }).success).toBe(false);
  });

  it('records consent only with who, when, how and the evidence, and never as "none"', () => {
    const full = { source: 'written', given_by: ' Dana Whitfield ', given_at: '2026-12-10T15:30:00.000Z', evidence: ' Signed the form. ' };
    expect(recordLeadConsentRequest.parse(full)).toEqual({ source: 'written', given_by: 'Dana Whitfield', given_at: '2026-12-10T15:30:00.000Z', evidence: 'Signed the form.' });
    for (const key of ['source', 'given_by', 'given_at', 'evidence'] as const) {
      const { [key]: _left, ...rest } = full;
      expect(recordLeadConsentRequest.safeParse(rest).success, key).toBe(false);
    }
    expect(recordLeadConsentRequest.safeParse({ ...full, source: 'none' }).success).toBe(false);
    expect(recordLeadConsentRequest.safeParse({ ...full, source: 'hubspot' }).success).toBe(false);
    expect(recordLeadConsentRequest.safeParse({ ...full, given_by: '  ' }).success).toBe(false);
    expect(recordLeadConsentRequest.safeParse({ ...full, given_at: '10 December' }).success).toBe(false);
    expect(recordLeadConsentRequest.safeParse({ ...full, evidence: 'x'.repeat(501) }).success).toBe(false);
  });

  it('takes a consent removal with or without a reason', () => {
    expect(withdrawLeadConsentRequest.parse({})).toEqual({});
    expect(withdrawLeadConsentRequest.parse({ reason: ' Wrong person. ' })).toEqual({ reason: 'Wrong person.' });
    expect(withdrawLeadConsentRequest.safeParse({ reason: '' }).success).toBe(false);
  });

  it('reads a lead answered without its consent as having none on record', () => {
    expect(leadDetail.shape.consent.parse(undefined)).toBeNull();
  });

  it('takes one bulk action at a time, at most 500 leads', () => {
    const ids = Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(leadsBulkRequest.safeParse({ action: 'pause_dialing', ids }).success).toBe(false);
    expect(leadsBulkRequest.safeParse({ action: 'explode', ids: ids.slice(0, 1) }).success).toBe(false);
  });
});

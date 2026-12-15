import { describe, expect, it } from 'vitest';
import { deliveryReasonText, deliveryStatusLabel, deliveryStatusVariant, failedTryText } from './integration-deliveries';

describe('integration deliveries', () => {
  it('labels and tones each status', () => {
    expect([deliveryStatusLabel('pending'), deliveryStatusVariant('pending')]).toEqual(['Waiting', 'info']);
    expect([deliveryStatusLabel('failed'), deliveryStatusVariant('failed')]).toEqual(['Failed', 'danger']);
    expect([deliveryStatusLabel('ambiguous'), deliveryStatusVariant('ambiguous')]).toEqual(['Several matches', 'warning']);
    expect([deliveryStatusLabel('later'), deliveryStatusVariant('later')]).toEqual(['later', 'outline']);
  });

  it('puts a stored reason into words and shows an unknown one as stored', () => {
    expect(deliveryReasonText({ reason: 'rejected_403' })).toBe('The app refused it (HTTP 403)');
    expect(deliveryReasonText({ reason: 'several_by_phone' })).toBe('Several contacts share the lead’s phone number');
    expect(deliveryReasonText({ reason: 'something_new' })).toBe('something_new');
    expect(deliveryReasonText({ reason: null })).toBeNull();
  });

  it('says what the last failed try met', () => {
    expect(failedTryText({ last_step: 'search', last_status: 403, last_error: 'MISSING_SCOPES' })).toBe('Contact search · HTTP 403 · MISSING_SCOPES');
    expect(failedTryText({ last_step: 'create', last_status: 429, last_error: 'RATE_LIMIT/DAILY' })).toBe('Contact create · HTTP 429 · RATE_LIMIT/DAILY');
    expect(failedTryText({ last_step: 'refresh', last_status: 502, last_error: null })).toBe('Access token · HTTP 502');
  });

  it('says a try got no answer, or the network word when there is one', () => {
    expect(failedTryText({ last_step: 'search', last_status: null, last_error: 'timeout' })).toBe('Contact search · timeout');
    expect(failedTryText({ last_step: 'update', last_status: null, last_error: null })).toBe('Contact update · no answer');
    expect(failedTryText({ last_step: null, last_status: null, last_error: null })).toBeNull();
  });
});

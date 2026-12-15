import { describe, expect, it } from 'vitest';
import { contactLookup, fillEmpty, ownProperties, retryDelayMs, standardProperties } from './hubspot-contact';

const person = { firstName: ' Dana ', lastName: null, email: 'Dana@Example.com', phoneE164: '+14165550123' };

describe('what a lead writes to a HubSpot contact', () => {
  it('sends only the standard fields we hold', () => {
    expect(standardProperties(person)).toEqual({ firstname: 'Dana', phone: '+14165550123', email: 'dana@example.com' });
    expect(standardProperties({ firstName: '', lastName: ' ', email: null, phoneE164: null })).toEqual({});
  });

  it('fills a standard field only where the contact has nothing', () => {
    const ours = standardProperties(person);
    expect(fillEmpty({ firstname: 'D.', lastname: null, phone: ' ', email: 'dana@example.com' }, ours)).toEqual({ phone: '+14165550123' });
    expect(fillEmpty({}, ours)).toEqual(ours);
  });

  it('writes the stage as our own properties and clears the lost reason unless the lead is lost', () => {
    const at = new Date('2026-12-14T10:00:00.000Z');
    const base = { funnelName: 'Inbound', stageName: 'Qualified', lostReason: 'not_now', changedAt: at };
    expect(ownProperties({ ...base, stageType: 'open' })).toEqual({ oraly_funnel: 'Inbound', oraly_stage: 'Qualified', oraly_lead_status: 'open', oraly_lost_reason: '', oraly_stage_changed_at: '2026-12-14T10:00:00.000Z' });
    expect(ownProperties({ ...base, stageType: 'lost' }).oraly_lost_reason).toBe('not_now');
    expect(ownProperties({ ...base, stageType: 'lost', lostReason: null }).oraly_lost_reason).toBe('');
  });
});

describe('how a lead is looked for', () => {
  it('uses the email when there is one, and carries the phone without its country code', () => {
    expect(contactLookup(person)).toEqual({ email: 'dana@example.com', phone: '+14165550123', nationalPhone: '4165550123' });
    expect(contactLookup({ ...person, email: null })).toEqual({ email: null, phone: '+14165550123', nationalPhone: '4165550123' });
  });

  it('has nothing to look for without an email or a phone', () => {
    expect(contactLookup({ firstName: 'Dana', lastName: null, email: ' ', phoneE164: null })).toBeNull();
  });
});

describe('the wait before another try', () => {
  it('doubles from a minute to an hour at most, and waits longer when HubSpot asks', () => {
    expect([1, 2, 3, 7, 20].map((n) => retryDelayMs(n, null) / 60_000)).toEqual([1, 2, 4, 60, 60]);
    expect(retryDelayMs(1, 10 * 60_000)).toBe(10 * 60_000);
    expect(retryDelayMs(5, 1_000)).toBe(16 * 60_000);
  });
});

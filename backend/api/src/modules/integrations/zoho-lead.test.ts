import { describe, expect, it } from 'vitest';
import {
  ZOHO_UNKNOWN_NAME,
  zohoDateTime,
  zohoFillEmpty,
  zohoLookup,
  zohoMatches,
  zohoNewLeadFields,
  zohoOwnValues,
  zohoStandardFields,
} from './zoho-lead';

const person = { firstName: ' Dana ', lastName: null, email: 'Dana@Example.com', phoneE164: '+14165550123' };
const nobody = { firstName: null, lastName: null, email: null, phoneE164: null };

describe('what a lead writes to a Zoho lead', () => {
  it('sends only the standard fields we hold', () => {
    expect(zohoStandardFields(person)).toEqual({ First_Name: 'Dana', Phone: '+14165550123', Email: 'dana@example.com' });
    expect(zohoStandardFields({ ...nobody, firstName: '', lastName: ' ' })).toEqual({});
  });

  it('gives a new lead the last name Zoho requires', () => {
    expect(zohoNewLeadFields({ ...person, lastName: 'Okafor' })).toMatchObject({ First_Name: 'Dana', Last_Name: 'Okafor' });
    // One name known: it is the last name, and is not written twice.
    expect(zohoNewLeadFields(person)).toEqual({ Last_Name: 'Dana', Phone: '+14165550123', Email: 'dana@example.com' });
    expect(zohoNewLeadFields({ ...nobody, phoneE164: '+14165550123', email: 'a@b.co' }).Last_Name).toBe('+14165550123');
    expect(zohoNewLeadFields({ ...nobody, email: 'a@b.co' }).Last_Name).toBe('a@b.co');
    expect(zohoNewLeadFields(nobody)).toEqual({ Last_Name: ZOHO_UNKNOWN_NAME });
  });

  it('fills a standard field only where the Zoho lead has nothing', () => {
    const ours = zohoStandardFields(person);
    expect(zohoFillEmpty({ First_Name: 'D.', Phone: ' ', Email: 'dana@example.com' }, ours)).toEqual({ Phone: '+14165550123' });
    expect(zohoFillEmpty({}, ours)).toEqual(ours);
  });

  it('writes a date-time to the second with an offset', () => {
    expect(zohoDateTime(new Date('2026-12-18T10:00:05.678Z'))).toBe('2026-12-18T10:00:05+00:00');
  });

  it('writes our own fields under the names the account gave them', () => {
    const at = new Date('2026-12-18T10:00:00.000Z');
    const base = { funnelName: 'Inbound', stageName: 'Qualified', lostReason: 'not_now', changedAt: at };
    const names = { funnel: 'Oraly_Funnel', stage: 'Oraly_Stage', status: 'Oraly_Lead_Status', lostReason: 'Oraly_Lost_Reason1', changedAt: 'Changed' };
    expect(zohoOwnValues(names, { ...base, stageType: 'open' })).toEqual({
      Oraly_Funnel: 'Inbound',
      Oraly_Stage: 'Qualified',
      Oraly_Lead_Status: 'open',
      Oraly_Lost_Reason1: null,
      Changed: '2026-12-18T10:00:00+00:00',
    });
    expect(zohoOwnValues(names, { ...base, stageType: 'lost' }).Oraly_Lost_Reason1).toBe('not_now');
  });

  it('leaves out a field the account does not have', () => {
    const event = { funnelName: 'Inbound', stageName: 'New', stageType: 'open' as const, lostReason: null, changedAt: new Date(0) };
    expect(zohoOwnValues({ stage: 'Oraly_Stage' }, event)).toEqual({ Oraly_Stage: 'New' });
    expect(zohoOwnValues({}, event)).toEqual({});
  });
});

describe('finding the Zoho lead of a person', () => {
  it('looks by email first, and by nothing when we hold neither', () => {
    expect(zohoLookup(person)).toEqual({ email: 'dana@example.com', phone: '+14165550123', nationalPhone: '4165550123' });
    expect(zohoLookup({ ...nobody, phoneE164: '+14165550123' })).toMatchObject({ email: null, nationalPhone: '4165550123' });
    expect(zohoLookup(nobody)).toBeNull();
  });

  it('holds a search result to the email exactly', () => {
    const lookup = zohoLookup(person)!;
    expect(zohoMatches(lookup, { Email: 'DANA@example.com' })).toBe(true);
    expect(zohoMatches(lookup, { Email: null, Secondary_Email: 'dana@example.com' })).toBe(true);
    // Zoho's search answers records that only contain the value.
    expect(zohoMatches(lookup, { Email: 'xdana@example.com' })).toBe(false);
    expect(zohoMatches(lookup, { Email: 'dana@example.com.au' })).toBe(false);
    // With an email to go by, a shared phone number is not a match.
    expect(zohoMatches(lookup, { Email: 'other@example.com', Phone: '+14165550123' })).toBe(false);
  });

  it('holds a search result to the number digit for digit, however it was typed', () => {
    const lookup = zohoLookup({ ...nobody, phoneE164: '+14165550123' })!;
    for (const held of ['+14165550123', '(416) 555-0123', '416.555.0123', '1 416 555 0123', '04165550123']) {
      expect(zohoMatches(lookup, { Phone: held }), held).toBe(true);
    }
    expect(zohoMatches(lookup, { Phone: null, Mobile: '416-555-0123' })).toBe(true);
    expect(zohoMatches(lookup, { Phone: '4165550124' })).toBe(false);
    expect(zohoMatches(lookup, { Phone: '555-0123' })).toBe(false);
    expect(zohoMatches(lookup, { Phone: '', Mobile: null })).toBe(false);
  });
});

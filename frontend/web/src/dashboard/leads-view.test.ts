import { describe, expect, it } from 'vitest';
import { CONSENT_SOURCES, consentAction, consentGivenAt, consentProblems, dateInputValue, hasCallingConsent, leadName, leadPlace, leadSource } from './leads-view';

describe('leadName', () => {
  it('joins the parts there are', () => {
    expect(leadName({ first_name: ' Amira ', last_name: 'Haddad' })).toBe('Amira Haddad');
    expect(leadName({ first_name: null, last_name: 'Haddad' })).toBe('Haddad');
    expect(leadName({ first_name: ' ', last_name: null })).toBeNull();
  });
});

describe('leadSource', () => {
  it('tells a HubSpot contact from a lead made in Oraly', () => {
    expect(leadSource('hubspot')).toEqual({ kind: 'hubspot' });
    expect(leadSource('HubSpot ')).toEqual({ kind: 'hubspot' });
    expect(leadSource('zoho')).toEqual({ kind: 'zoho' });
    expect(leadSource(' Zoho')).toEqual({ kind: 'zoho' });
    expect(leadSource(null)).toEqual({ kind: 'oraly' });
    expect(leadSource('  ')).toEqual({ kind: 'oraly' });
  });

  it('shows any other source in its own words', () => {
    expect(leadSource('Trade show')).toEqual({ kind: 'other', text: 'Trade show' });
  });
});

describe('leadPlace', () => {
  const funnels = [{ id: 'f1', name: 'New enquiries', stages: [{ id: 's1', name: 'New' }] as never }];

  it('names the workflow and the stage', () => {
    expect(leadPlace({ funnel_id: 'f1', stage_id: 's1' }, funnels)).toEqual({ workflow: 'New enquiries', stage: 'New' });
  });

  it('answers nothing for one that is no longer there or not loaded yet', () => {
    expect(leadPlace({ funnel_id: 'f1', stage_id: 'gone' }, funnels)).toEqual({ workflow: 'New enquiries', stage: null });
    expect(leadPlace({ funnel_id: 'f9', stage_id: 's1' }, funnels)).toEqual({ workflow: null, stage: null });
    expect(leadPlace({ funnel_id: 'f1', stage_id: 's1' }, undefined)).toEqual({ workflow: null, stage: null });
  });
});

describe('hasCallingConsent', () => {
  it('is false for an imported lead, which has none', () => {
    expect(hasCallingConsent({ consent_source: 'none' })).toBe(false);
    expect(hasCallingConsent({ consent_source: 'web_form' })).toBe(true);
  });
});

describe('the consent form', () => {
  const now = new Date(2026, 11, 17, 9, 30);
  const full = { givenBy: 'Dana Whitfield', date: '2026-12-10', source: 'phone_optin', evidence: 'Agreed at the desk.' } as const;

  it('writes a day the way a date input holds it', () => {
    expect(dateInputValue(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });

  it('passes a complete form, today included', () => {
    expect(consentProblems(full, now)).toEqual([]);
    expect(consentProblems({ ...full, date: '2026-12-17' }, now)).toEqual([]);
  });

  it('names each thing that is missing, in the form\'s order', () => {
    expect(consentProblems({ givenBy: '  ', date: '', source: '', evidence: ' ' }, now)).toEqual(['givenBy', 'date', 'source', 'evidence']);
  });

  it('refuses tomorrow, a date that is not one, and evidence that is too long', () => {
    expect(consentProblems({ ...full, date: '2026-12-18' }, now)).toEqual(['future']);
    expect(consentProblems({ ...full, date: '17/12/2026' }, now)).toEqual(['date']);
    expect(consentProblems({ ...full, evidence: 'x'.repeat(501) }, now)).toEqual(['evidenceLong']);
  });

  it('sends now for today and noon for an earlier day, never a time ahead of now', () => {
    expect(consentGivenAt('2026-12-17', now)).toBe(now.toISOString());
    const earlier = new Date(consentGivenAt('2026-12-10', now));
    expect(dateInputValue(earlier)).toBe('2026-12-10');
    expect(earlier.getHours()).toBe(12);
    expect(earlier.getTime()).toBeLessThan(now.getTime());
  });

  it('offers every way but "none"', () => {
    expect(CONSENT_SOURCES).toEqual(['web_form', 'phone_optin', 'written', 'existing_customer', 'other']);
  });
});

describe('consentAction', () => {
  it('reviews a suggestion first, views consent on record, and otherwise opens the form', () => {
    expect(consentAction({ consent_source: 'none', consent_suggested: true })).toBe('review');
    expect(consentAction({ consent_source: 'none', consent_suggested: false })).toBe('record');
    expect(consentAction({ consent_source: 'call', consent_suggested: false })).toBe('manage');
    expect(consentAction({ consent_source: 'written', consent_suggested: true })).toBe('manage');
  });
});

import { describe, expect, it } from 'vitest';
import { checkTestDestination } from './call-my-phone';

describe('checkTestDestination', () => {
  it('accepts a real number in an allowed country, normalised to E.164', () => {
    expect(checkTestDestination('+1 416 555 0123', ['CA'])).toMatchObject({ ok: true, country: 'CA' });
    expect(checkTestDestination('+12125551234', ['US', 'CA'])).toEqual({ ok: true, e164: '+12125551234', country: 'US' });
  });

  it('reads the number as the customer typed it: Eastern Arabic digits, 00 for +, or national in an allowed country', () => {
    const saudi = { ok: true, e164: '+966501234567', country: 'SA' };
    expect(checkTestDestination('٠٥٠١٢٣٤٥٦٧', ['SA'])).toEqual(saudi);
    expect(checkTestDestination('050 123 4567', ['SA'])).toEqual(saudi);
    expect(checkTestDestination('\u2066+966 50 123 4567\u2069', ['SA'])).toEqual(saudi);
    expect(checkTestDestination('00966501234567', ['SA'])).toEqual(saudi);
    expect(checkTestDestination('(212) 555-1234', ['CA', 'US'])).toEqual({ ok: true, e164: '+12125551234', country: 'US' });
  });

  it('refuses a number that is not real for its country', () => {
    expect(checkTestDestination('+11234567890', ['US', 'CA'])).toEqual({ ok: false, reason: 'invalid' });
    expect(checkTestDestination('not a number', ['US'])).toEqual({ ok: false, reason: 'invalid' });
    expect(checkTestDestination('0501234567', ['US'])).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses a country the call may not go to', () => {
    expect(checkTestDestination('+966501234567', ['US', 'CA'])).toEqual({ ok: false, reason: 'country' });
    expect(checkTestDestination('+966501234567', ['SA'])).toMatchObject({ ok: true, country: 'SA' });
  });

  it('refuses a premium-rate number', () => {
    expect(checkTestDestination('+19005551234', ['US'])).toEqual({ ok: false, reason: 'type' });
  });

  describe('extra countries (the `test_call_extra_countries` platform setting)', () => {
    it('rings a number in an extra country when it is typed with its country code', () => {
      const indian = { ok: true, e164: '+919876543210', country: 'IN' };
      expect(checkTestDestination('+91 98765 43210', ['US', 'CA'], ['IN'])).toEqual(indian);
      expect(checkTestDestination('00919876543210', ['US', 'CA'], ['IN'])).toEqual(indian);
    });

    it('never reads a national number as an extra country', () => {
      // Ten digits a customer in Canada types are a North American number or nothing.
      expect(checkTestDestination('9876543210', ['US', 'CA'], ['IN'])).toEqual({ ok: false, reason: 'invalid' });
      // Jamaica shares +1: dialled nationally it parses, and is still not a home country.
      expect(checkTestDestination('(876) 523-1234', ['US', 'CA'], ['JM'])).toEqual({ ok: false, reason: 'country' });
      expect(checkTestDestination('+1 876 523 1234', ['US', 'CA'], ['JM'])).toMatchObject({ ok: true, country: 'JM' });
    });

    it('changes nothing with no extra country, and nothing for a country not listed', () => {
      expect(checkTestDestination('+919876543210', ['US', 'CA'])).toEqual({ ok: false, reason: 'country' });
      expect(checkTestDestination('+919876543210', ['US', 'CA'], [])).toEqual({ ok: false, reason: 'country' });
      expect(checkTestDestination('+966501234567', ['US', 'CA'], ['IN'])).toEqual({ ok: false, reason: 'country' });
    });

    it('still refuses a premium-rate or unreal number in an extra country', () => {
      expect(checkTestDestination('+911234', ['US', 'CA'], ['IN'])).toEqual({ ok: false, reason: 'invalid' });
      expect(checkTestDestination('+19005551234', ['CA'], ['US'])).toEqual({ ok: false, reason: 'type' });
    });
  });
});

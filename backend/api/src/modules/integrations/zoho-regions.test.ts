import { describe, expect, it } from 'vitest';
import { ZOHO_REGIONS, regionOfRedirect, zohoAccountsUrl, zohoApiDomain } from './zoho-regions';

describe('regionOfRedirect', () => {
  it('reads the region Zoho names, with or without the accounts server', () => {
    expect(regionOfRedirect('eu', 'https://accounts.zoho.eu')).toBe('eu');
    expect(regionOfRedirect('IN', undefined)).toBe('in');
    expect(regionOfRedirect('ca', 'https://accounts.zohocloud.ca')).toBe('ca');
    expect(regionOfRedirect('ae', 'https://accounts.zoho.ae')).toBe('ae');
    expect(regionOfRedirect('sg', 'https://accounts.zoho.sg')).toBe('sg');
    expect(regionOfRedirect('uk', 'https://accounts.zoho.uk')).toBe('uk');
  });

  it('takes a redirect with no location as the US', () => {
    expect(regionOfRedirect(undefined, undefined)).toBe('us');
    expect(regionOfRedirect(undefined, 'https://accounts.zoho.com')).toBe('us');
  });

  it('refuses a region it does not know', () => {
    expect(regionOfRedirect('cn', 'https://accounts.zoho.com.cn')).toBeNull();
    expect(regionOfRedirect('', undefined)).toBeNull();
    expect(regionOfRedirect('xx', undefined)).toBeNull();
  });

  it('refuses an accounts server that is not the region’s own', () => {
    for (const server of [
      'https://accounts.zoho.eu.evil.example',
      'https://evil.example',
      'http://accounts.zoho.eu',
      'https://accounts.zoho.eu:8443',
      'https://accounts.zoho.eu/path',
      'https://user@accounts.zoho.eu',
      'https://accounts.zoho.com',
      'not a url',
      '',
    ]) {
      expect(regionOfRedirect('eu', server), server).toBeNull();
    }
  });
});

describe('zohoApiDomain', () => {
  it('keeps the region’s own API origin', () => {
    expect(zohoApiDomain('us', 'https://www.zohoapis.com')).toBe('https://www.zohoapis.com');
    expect(zohoApiDomain('eu', 'https://www.zohoapis.eu/')).toBe('https://www.zohoapis.eu');
    expect(zohoApiDomain('au', 'https://WWW.ZOHOAPIS.COM.AU')).toBe('https://www.zohoapis.com.au');
  });

  it('refuses another region’s origin and anything that is not a bare https origin', () => {
    for (const value of ['https://www.zohoapis.com', 'https://www.zohoapis.eu.evil.example', 'http://www.zohoapis.eu', 'https://www.zohoapis.eu/crm', 'https://www.zohoapis.eu:444', 'https://evil.example', '', null, 7]) {
      expect(zohoApiDomain('eu', value), String(value)).toBeNull();
    }
  });
});

describe('zohoAccountsUrl', () => {
  it('has an address for every region', () => {
    for (const region of ZOHO_REGIONS) expect(zohoAccountsUrl(region)).toMatch(/^https:\/\/accounts\.zoho(cloud)?\.[a-z.]+$/);
  });
});

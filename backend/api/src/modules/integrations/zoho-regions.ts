/*
 * Zoho's data centres, as far as a connection needs them. An account lives in one; Zoho names
 * it on the redirect back (`location`) together with the token server to use
 * (`accounts-server`). Both arrive in a query string anyone can write, and the token request
 * carries our client secret, so neither is ever used as received: the region picks an address
 * from this table, and an `accounts-server` that is not the table's own is refused.
 *
 * China is left out: its accounts are authorised from a separate sign-in address, which we
 * do not send anyone to.
 */

export const ZOHO_REGIONS = ['us', 'eu', 'in', 'au', 'jp', 'ca', 'sa', 'ae', 'sg', 'uk'] as const;
export type ZohoRegion = (typeof ZOHO_REGIONS)[number];

interface RegionHosts {
  accounts: string;
  /** The API hosts a token of this region may be sent to. */
  api: readonly string[];
}

const HOSTS: Record<ZohoRegion, RegionHosts> = {
  us: { accounts: 'accounts.zoho.com', api: ['www.zohoapis.com'] },
  eu: { accounts: 'accounts.zoho.eu', api: ['www.zohoapis.eu'] },
  in: { accounts: 'accounts.zoho.in', api: ['www.zohoapis.in'] },
  au: { accounts: 'accounts.zoho.com.au', api: ['www.zohoapis.com.au'] },
  jp: { accounts: 'accounts.zoho.jp', api: ['www.zohoapis.jp'] },
  ca: { accounts: 'accounts.zohocloud.ca', api: ['www.zohoapis.ca'] },
  sa: { accounts: 'accounts.zoho.sa', api: ['www.zohoapis.sa'] },
  ae: { accounts: 'accounts.zoho.ae', api: ['www.zohoapis.ae'] },
  sg: { accounts: 'accounts.zoho.sg', api: ['www.zohoapis.sg'] },
  uk: { accounts: 'accounts.zoho.uk', api: ['www.zohoapis.uk'] },
};

/** Where every sign-in starts; Zoho sends the person on to their own data centre. */
export const ZOHO_AUTH_URL = 'https://accounts.zoho.com/oauth/v2/auth';

export function isZohoRegion(value: unknown): value is ZohoRegion {
  return typeof value === 'string' && (ZOHO_REGIONS as readonly string[]).includes(value);
}

export function zohoAccountsUrl(region: ZohoRegion): string {
  return `https://${HOSTS[region].accounts}`;
}

function hostOf(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    // Nothing but a bare https origin: no port, no path, no user, no query.
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The region of a redirect back, or null when it cannot be trusted. No `location` at all is
 * the US: Zoho sends none for a client without multi-DC. A named `accounts-server` must be
 * the region's own.
 */
export function regionOfRedirect(location: string | undefined, accountsServer: string | undefined): ZohoRegion | null {
  const region = location === undefined ? 'us' : location.toLowerCase();
  if (!isZohoRegion(region)) return null;
  if (accountsServer !== undefined && hostOf(accountsServer) !== HOSTS[region].accounts) return null;
  return region;
}

/** The API origin to store for a connection, or null when it is not one of the region's own. */
export function zohoApiDomain(region: ZohoRegion, apiDomain: unknown): string | null {
  const host = typeof apiDomain === 'string' ? hostOf(apiDomain) : null;
  return host && HOSTS[region].api.includes(host) ? `https://${host}` : null;
}

import { ZOHO_SCOPES } from '@portal/schemas';

/*
 * Zoho, as far as `ZohoGateway` uses it: the token and revoke endpoints of each data centre's
 * accounts server, and the organisation read of its API. The real gateway runs against it, so
 * its request shapes and its reading of Zoho's answers are under test too.
 *
 * Shaped after Zoho's v8 documentation: a refused token request is HTTP 200 with `error`, a
 * refresh answers no refresh token, every consent issues a refresh token of its own, and each
 * data centre may hold its own client secret.
 */

export type FakeRegion = 'us' | 'eu' | 'in' | 'au' | 'jp' | 'ca' | 'sa' | 'ae' | 'sg' | 'uk';

const ACCOUNTS: Record<FakeRegion, string> = {
  us: 'https://accounts.zoho.com',
  eu: 'https://accounts.zoho.eu',
  in: 'https://accounts.zoho.in',
  au: 'https://accounts.zoho.com.au',
  jp: 'https://accounts.zoho.jp',
  ca: 'https://accounts.zohocloud.ca',
  sa: 'https://accounts.zoho.sa',
  ae: 'https://accounts.zoho.ae',
  sg: 'https://accounts.zoho.sg',
  uk: 'https://accounts.zoho.uk',
};
const API: Record<FakeRegion, string> = {
  us: 'https://www.zohoapis.com',
  eu: 'https://www.zohoapis.eu',
  in: 'https://www.zohoapis.in',
  au: 'https://www.zohoapis.com.au',
  jp: 'https://www.zohoapis.jp',
  ca: 'https://www.zohoapis.ca',
  sa: 'https://www.zohoapis.sa',
  ae: 'https://www.zohoapis.ae',
  sg: 'https://www.zohoapis.sg',
  uk: 'https://www.zohoapis.uk',
};

export interface FakeZohoOrg {
  id: string;
  region: FakeRegion;
  company: string;
}

export function zohoOrg(id: string, region: FakeRegion = 'us', company = `Org ${id}`): FakeZohoOrg {
  return { id, region, company };
}

export class FakeZoho {
  private codes = new Map<string, FakeZohoOrg>();
  private refreshTokens = new Map<string, FakeZohoOrg>();
  private accessTokens = new Map<string, FakeZohoOrg>();
  private n = 0;
  revoked: string[] = [];
  requests: { url: string; method: string; body: string; authorization: string | null }[] = [];
  /** Set to make one endpoint answer 500: `token`, `org`, `revoke`. */
  down = new Set<string>();
  issueRefreshToken = true;
  /** The client secret each data centre expects; one without an entry expects `secret`. */
  secret = 'test-zoho-secret';
  regionalSecrets: Partial<Record<FakeRegion, string>> = {};
  /** What the token answer names as the API address, when a test wants a wrong one. */
  apiDomainOverride: string | null = null;
  /** The `scope` of the token answer; null leaves the field out, as Zoho's documented example does. */
  grantedScope: string | null = ZOHO_SCOPES.join(' ');
  /** The next refresh is answered as throttled. */
  throttleRefresh = false;

  /** The code Zoho would put on the redirect after this organisation's admin approved. */
  codeFor(org: FakeZohoOrg): string {
    const code = `zcode-${++this.n}`;
    this.codes.set(code, org);
    return code;
  }

  /** What the redirect back carries for this organisation, beside `state` and `code`. */
  redirectOf(org: FakeZohoOrg): { location: string; 'accounts-server': string } {
    return { location: org.region, 'accounts-server': ACCOUNTS[org.region] };
  }

  honours(refreshToken: string): boolean {
    return this.refreshTokens.has(refreshToken);
  }

  /** The person removed our access in Zoho. */
  revokeEverythingFor(org: FakeZohoOrg): void {
    for (const [token, owner] of this.refreshTokens) if (owner.id === org.id) this.refreshTokens.delete(token);
    for (const [token, owner] of this.accessTokens) if (owner.id === org.id) this.accessTokens.delete(token);
  }

  /** Token requests of one kind, for counting. */
  tokenRequests(grant: 'authorization_code' | 'refresh_token'): number {
    return this.requests.filter((r) => r.url.endsWith('/oauth/v2/token') && new URLSearchParams(r.body).get('grant_type') === grant).length;
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    this.requests.push({ url: input, method: init?.method ?? 'GET', body, authorization: headers.get('authorization') });

    const accountsRegion = (Object.keys(ACCOUNTS) as FakeRegion[]).find((r) => ACCOUNTS[r] === url.origin);
    if (accountsRegion && url.pathname === '/oauth/v2/token' && !url.search) return this.token(accountsRegion, new URLSearchParams(body));
    if (accountsRegion && url.pathname === '/oauth/v2/token/revoke') return this.revoke(url.searchParams.get('token') ?? '');
    const apiRegion = (Object.keys(API) as FakeRegion[]).find((r) => API[r] === url.origin);
    if (apiRegion && url.pathname === '/crm/v8/org') return this.org(apiRegion, headers.get('authorization'));
    return json(404, { code: 'INVALID_URL_PATTERN' });
  };

  private token(region: FakeRegion, form: URLSearchParams): Response {
    if (this.down.has('token')) return json(500, {});
    if (form.get('client_id') !== 'test-zoho-client') return json(200, { error: 'invalid_client' });
    if (form.get('client_secret') !== (this.regionalSecrets[region] ?? this.secret)) return json(200, { error: 'invalid_client_secret' });

    if (form.get('grant_type') === 'authorization_code') {
      const code = form.get('code') ?? '';
      const org = this.codes.get(code);
      // A code is good once, and only at the token server of the organisation's own data centre.
      if (!org || org.region !== region || form.get('redirect_uri') !== process.env.ZOHO_REDIRECT_URI) return json(200, { error: 'invalid_code' });
      this.codes.delete(code);
      const access = this.mintAccess(org);
      const answer: Record<string, unknown> = { access_token: access, api_domain: this.apiDomainOverride ?? API[region], token_type: 'Bearer', expires_in: 3600 };
      if (this.grantedScope !== null) answer.scope = this.grantedScope;
      if (this.issueRefreshToken) {
        const refresh = `zrefresh-${++this.n}`;
        this.refreshTokens.set(refresh, org);
        answer.refresh_token = refresh;
      }
      return json(200, answer);
    }

    if (form.get('grant_type') === 'refresh_token') {
      if (this.throttleRefresh) {
        this.throttleRefresh = false;
        return json(400, { error_description: 'You have made too many requests continuously. Please try again after some time.', error: 'Access Denied', status: 'failure' });
      }
      const org = this.refreshTokens.get(form.get('refresh_token') ?? '');
      if (!org || org.region !== region) return json(200, { error: 'invalid_code' });
      return json(200, { access_token: this.mintAccess(org), api_domain: API[region], token_type: 'Bearer', expires_in: 3600 });
    }
    return json(200, { error: 'invalid_request' });
  }

  private mintAccess(org: FakeZohoOrg): string {
    const access = `zaccess-${++this.n}`;
    this.accessTokens.set(access, org);
    return access;
  }

  private revoke(token: string): Response {
    if (this.down.has('revoke')) return json(500, {});
    if (!this.refreshTokens.delete(token)) return json(200, { status: 'failure', error: 'invalid_token' });
    this.revoked.push(token);
    return json(200, { status: 'success' });
  }

  private org(region: FakeRegion, authorization: string | null): Response {
    if (this.down.has('org')) return json(500, {});
    const token = authorization?.startsWith('Zoho-oauthtoken ') ? authorization.slice('Zoho-oauthtoken '.length) : '';
    const org = this.accessTokens.get(token);
    if (!org || org.region !== region) return json(401, { code: 'INVALID_TOKEN', status: 'error' });
    return json(200, { org: [{ id: org.id, zgid: `9${org.id}`, company_name: org.company, primary_email: `owner@org-${org.id}.example`, type: 'production' }] });
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

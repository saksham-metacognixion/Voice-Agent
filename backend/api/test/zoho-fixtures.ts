import { ZOHO_SCOPES } from '@portal/schemas';

/*
 * Zoho, as far as `ZohoGateway` uses it: the token and revoke endpoints of each data centre's
 * accounts server, the organisation read of its API, and the Leads module: its fields, its
 * search, a lead's insert and update, its views and a view's leads page by page. The real gateway runs against it, so its request
 * shapes and its reading of Zoho's answers are under test too.
 *
 * The Leads module behaves as Zoho's v8 reference says where it says: a search answers records
 * that only contain the value and 204 when there are none, never a converted lead unless asked;
 * a lead needs a last name; a refused record sits inside the answer; a new field's API name is
 * Zoho's to choose and is not in the create's answer. Where the reference is silent the fake
 * takes the stricter reading: a field Zoho does not have is dropped from a write without a word.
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

export interface FakeLead {
  id: string;
  orgId: string;
  fields: Record<string, unknown>;
  /** How many times it was written after it was made. */
  updates: number;
  converted: boolean;
  /** Not in the search index yet. */
  unindexed: boolean;
}

const STANDARD_LEAD_FIELDS = ['First_Name', 'Last_Name', 'Company', 'Email', 'Secondary_Email', 'Phone', 'Mobile', 'Lead_Source', 'Description'];
const digits = (value: unknown): string => (typeof value === 'string' ? value.replace(/\D/g, '') : '');

export class FakeZoho {
  leads: FakeLead[] = [];
  /** Per organisation: the custom Leads fields, label to API name. */
  customFields = new Map<string, Map<string, { apiName: string; type: string }>>();
  /** Organisations whose edition takes no (more) custom fields. */
  noCustomFields = new Set<string>();
  /** Organisations that keep a lead's email unique. */
  uniqueEmail = new Set<string>();
  /** What an organisation's new API names start with, when a test wants names nobody could guess. */
  apiNamePrefix = new Map<string, string>();
  /** New leads stay out of the search index until `index()`. */
  searchLags = false;
  /** Answer the next n Leads requests with this. */
  failCrm: { status: number; times: number; code?: string; retryAfter?: string } | null = null;
  /** The next n Leads requests get no answer at all: the request throws this. */
  dropCrm: { error: Error; times: number } | null = null;

  /** The views of each organisation's Leads module. `leadIds` null: every lead of the organisation. */
  views = new Map<string, { id: string; name: string; leadIds: string[] | null }[]>();
  /** Zoho hands out no page token: past its first 2,000 records a view cannot be read on. */
  noPageTokens = false;
  /** Records a view answers by page number before it wants a token. Zoho's is 2,000. */
  pagedByNumber = 2_000;

  addView(org: FakeZohoOrg, name: string, leadIds: string[] | null = null): string {
    const id = `70000000000${String(++this.n)}`;
    this.views.set(org.id, [...(this.views.get(org.id) ?? []), { id, name, leadIds }]);
    return id;
  }

  removeView(org: FakeZohoOrg, id: string): void {
    this.views.set(org.id, (this.views.get(org.id) ?? []).filter((v) => v.id !== id));
  }

  /** A lead the business already had in Zoho. */
  seedLead(org: FakeZohoOrg, fields: Record<string, unknown>): FakeLead {
    const lead: FakeLead = { id: `50000000000${String(1000 + ++this.n)}`, orgId: org.id, fields: { ...fields }, updates: 0, converted: false, unindexed: false };
    this.leads.push(lead);
    return lead;
  }

  leadsOf(org: FakeZohoOrg): FakeLead[] {
    return this.leads.filter((l) => l.orgId === org.id);
  }

  deleteLead(id: string): void {
    this.leads = this.leads.filter((l) => l.id !== id);
  }

  /** The business converted the lead to a contact: it leaves the Leads module for every write. */
  convertLead(id: string): void {
    const lead = this.leads.find((l) => l.id === id);
    if (lead) lead.converted = true;
  }

  index(): void {
    for (const lead of this.leads) lead.unindexed = false;
  }

  /** The API name an organisation gave one of our fields. */
  apiNameOf(org: FakeZohoOrg, label: string): string | undefined {
    return this.customFields.get(org.id)?.get(label)?.apiName;
  }

  crmRequests(): { url: string; method: string; body: string }[] {
    return this.requests.filter((r) => r.url.includes('/crm/v8/') && !r.url.endsWith('/crm/v8/org'));
  }

  private crm(url: URL, method: string, body: string, authorization: string | null, region: FakeRegion): Response {
    const token = authorization?.startsWith('Zoho-oauthtoken ') ? authorization.slice('Zoho-oauthtoken '.length) : '';
    const org = this.accessTokens.get(token);
    if (!org || org.region !== region) return json(401, { code: 'INVALID_TOKEN', details: {}, message: 'invalid oauth token', status: 'error' });
    const path = url.pathname.slice('/crm/v8'.length);
    const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    const custom = this.customFields.get(org.id) ?? new Map<string, { apiName: string; type: string }>();
    this.customFields.set(org.id, custom);

    if (path === '/settings/fields' && url.searchParams.get('module') === 'Leads') {
      if (method === 'GET') {
        return json(200, {
          fields: [
            ...STANDARD_LEAD_FIELDS.map((name) => ({ api_name: name, field_label: name.replace(/_/g, ' '), data_type: 'text', custom_field: false, system_mandatory: name === 'Last_Name' })),
            ...[...custom].map(([label, field]) => ({ api_name: field.apiName, field_label: label, data_type: field.type, custom_field: true, system_mandatory: false })),
          ],
        });
      }
      const wanted = (parsed.fields as { field_label: string; data_type: string }[] | undefined) ?? [];
      if (wanted.length > 5) return json(400, { code: 'LIMIT_EXCEEDED', details: {}, message: 'a maximum of five fields', status: 'error' });
      if (this.noCustomFields.has(org.id)) return json(400, { fields: wanted.map(() => ({ code: 'LIMIT_EXCEEDED', details: {}, message: 'custom field limit exceeded', status: 'error' })) });
      if (wanted.some((f) => custom.has(f.field_label))) return json(400, { fields: wanted.map(() => ({ code: 'DUPLICATE_DATA', details: { api_name: 'field_label' }, message: 'duplicate data', status: 'error' })) });
      for (const field of wanted) custom.set(field.field_label, { apiName: `${this.apiNamePrefix.get(org.id) ?? ''}${field.field_label.replace(/\s+/g, '_')}`, type: field.data_type });
      // No API name in the answer, as Zoho's.
      return json(201, { fields: wanted.map(() => ({ code: 'SUCCESS', details: { id: `60000000000${String(++this.n)}` }, message: 'field created', status: 'success' })) });
    }

    if (this.dropCrm && this.dropCrm.times > 0) {
      this.dropCrm.times -= 1;
      throw this.dropCrm.error;
    }
    if (this.failCrm && this.failCrm.times > 0) {
      this.failCrm.times -= 1;
      return new Response(JSON.stringify({ code: this.failCrm.code ?? 'INTERNAL_ERROR', details: {}, message: 'the lead a@b.example could not be handled', status: 'error' }), {
        status: this.failCrm.status,
        headers: { 'content-type': 'application/json', ...(this.failCrm.retryAfter ? { 'retry-after': this.failCrm.retryAfter } : {}) },
      });
    }

    const mine = this.leads.filter((l) => l.orgId === org.id);
    if (path === '/settings/custom_views' && method === 'GET') {
      if (url.searchParams.get('module') !== 'Leads') return json(400, { code: 'REQUIRED_PARAM_MISSING', details: { param: 'module' }, message: 'One of the expected parameter is missing', status: 'error' });
      const views = this.views.get(org.id) ?? [];
      return json(200, {
        custom_views: views.map((v) => ({ id: v.id, name: v.name, display_value: v.name, system_name: null, system_defined: false, category: 'created_by_me', default: false })),
        info: { per_page: 200, count: views.length, page: 1, more_records: false },
      });
    }
    if (path === '/Leads' && method === 'GET') {
      const view = (this.views.get(org.id) ?? []).find((v) => v.id === url.searchParams.get('cvid'));
      // Zoho's reference names no answer for a view that is not there; a refusal is the stricter reading.
      if (!view) return json(400, { code: 'INVALID_DATA', details: { param_name: 'cvid' }, message: 'the given cvid is invalid', status: 'error' });
      const names = (url.searchParams.get('fields') ?? '').split(',').filter(Boolean);
      if (names.length === 0) return json(400, { code: 'REQUIRED_PARAM_MISSING', details: { param: 'fields' }, message: 'One of the expected parameter is missing', status: 'error' });
      const perPage = Number(url.searchParams.get('per_page') ?? 200);
      const pageToken = url.searchParams.get('page_token');
      if (pageToken && url.searchParams.has('page')) return json(400, { code: 'AMBIGUITY_DURING_PROCESSING', details: {}, message: 'page and page_token cannot be used together', status: 'error' });
      let offset: number;
      if (pageToken) {
        const held = this.pageTokens.get(pageToken);
        if (held === undefined) return json(400, { code: 'INVALID_DATA', details: { param_name: 'page_token' }, message: 'invalid page token', status: 'error' });
        offset = held;
      } else {
        offset = (Number(url.searchParams.get('page') ?? 1) - 1) * perPage;
        if (offset >= this.pagedByNumber) return json(400, { code: 'DISCRETE_PAGINATION_LIMIT_EXCEEDED', details: {}, message: 'use page_token', status: 'error' });
      }
      const all = mine.filter((l) => !l.converted && (view.leadIds === null || view.leadIds.includes(l.id))).sort((a, b) => a.id.localeCompare(b.id));
      const rows = all.slice(offset, offset + perPage);
      if (rows.length === 0) return new Response(null, { status: 204 });
      const more = offset + perPage < all.length;
      let nextToken: string | null = null;
      if (more && !this.noPageTokens) {
        nextToken = `ztok-${++this.n}`;
        this.pageTokens.set(nextToken, offset + perPage);
      }
      return json(200, {
        data: rows.map((l) => ({ ...Object.fromEntries(names.map((name) => [name, l.fields[name] ?? null])), id: l.id })),
        info: { per_page: perPage, count: rows.length, page: pageToken ? null : offset / perPage + 1, more_records: more, next_page_token: nextToken },
      });
    }
    if (path === '/Leads/search' && method === 'GET') {
      const converted = url.searchParams.get('converted') === 'true';
      const email = url.searchParams.get('email')?.toLowerCase();
      const phone = url.searchParams.get('phone');
      const criteria = /^\(id:equals:(\d+)\)$/.exec(url.searchParams.get('criteria') ?? '');
      if (!email && !phone && !criteria) return json(400, { code: 'EXPECTED_PARAM_MISSING', details: {}, message: 'one of the expected parameter is missing', status: 'error' });
      // Loose, as Zoho's search is: a record that only contains the value is answered too.
      const found = mine.filter((l) => {
        if (l.converted !== converted || l.unindexed) return false;
        if (criteria) return l.id === criteria[1];
        if (email) return [l.fields.Email, l.fields.Secondary_Email].some((v) => typeof v === 'string' && v.toLowerCase().includes(email));
        return [l.fields.Phone, l.fields.Mobile].some((v) => digits(v).includes(digits(phone)));
      });
      if (found.length === 0) return new Response(null, { status: 204 });
      const names = (url.searchParams.get('fields') ?? '').split(',').filter(Boolean);
      return json(200, { data: found.map((l) => ({ ...Object.fromEntries(names.map((name) => [name, l.fields[name] ?? null])), id: l.id })), info: { count: found.length, more_records: false } });
    }

    const known = new Set([...STANDARD_LEAD_FIELDS, ...[...custom.values()].map((f) => f.apiName)]);
    const dateTimes = new Set([...custom.values()].filter((f) => f.type === 'datetime').map((f) => f.apiName));
    const record = ((parsed.data as Record<string, unknown>[] | undefined) ?? [])[0] ?? {};
    const badValue = Object.entries(record).find(([name, value]) => dateTimes.has(name) && value !== null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(String(value)));
    const refused = (code: string, details: Record<string, unknown>, message: string) => json(400, { data: [{ code, details, message, status: 'error' }] });
    // A field the organisation does not have is dropped, silently.
    const kept = Object.fromEntries(Object.entries(record).filter(([name]) => known.has(name)));

    if (path === '/Leads' && method === 'POST') {
      if (typeof record.Last_Name !== 'string' || !record.Last_Name.trim()) return refused('MANDATORY_NOT_FOUND', { api_name: 'Last_Name' }, 'required field not found');
      if (badValue) return refused('INVALID_DATA', { api_name: badValue[0], expected_data_type: 'datetime' }, 'invalid data');
      const twin = this.uniqueEmail.has(org.id) && typeof record.Email === 'string' ? mine.find((l) => !l.converted && l.fields.Email === record.Email) : undefined;
      if (twin) return refused('DUPLICATE_DATA', { api_name: 'Email', id: twin.id }, 'duplicate data');
      const lead: FakeLead = { id: `50000000000${String(1000 + ++this.n)}`, orgId: org.id, fields: kept, updates: 0, converted: false, unindexed: this.searchLags };
      this.leads.push(lead);
      return json(201, { data: [{ code: 'SUCCESS', details: { id: lead.id, Created_Time: '2026-12-18T10:00:00+00:00' }, message: 'record added', status: 'success' }] });
    }

    const one = /^\/Leads\/(\d+)$/.exec(path);
    if (one && method === 'PUT') {
      const lead = mine.find((l) => l.id === one[1] && !l.converted);
      if (!lead) return refused('INVALID_DATA', { api_name: 'id' }, 'the id given seems to be invalid');
      if (badValue) return refused('INVALID_DATA', { api_name: badValue[0], expected_data_type: 'datetime' }, 'invalid data');
      Object.assign(lead.fields, kept);
      lead.updates += 1;
      return json(200, { data: [{ code: 'SUCCESS', details: { id: lead.id, Modified_Time: '2026-12-18T10:00:00+00:00' }, message: 'record updated', status: 'success' }] });
    }
    return json(404, { code: 'INVALID_URL_PATTERN', details: {}, message: 'Please check if the URL trying to access is a correct one', status: 'error' });
  }

  private pageTokens = new Map<string, number>();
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
    if (apiRegion && url.pathname.startsWith('/crm/v8/')) return this.crm(url, init?.method ?? 'GET', body, headers.get('authorization'), apiRegion);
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

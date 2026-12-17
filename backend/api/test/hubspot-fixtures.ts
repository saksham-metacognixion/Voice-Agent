import { HUBSPOT_SCOPES } from '@portal/schemas';

/*
 * HubSpot, as far as `HubSpotGateway` uses it: the dated OAuth token, introspect and revoke
 * endpoints, the contacts it searches, creates, updates and reads in batches with their
 * properties, and the contact lists it searches and pages through. The real gateway runs against it, so its request shapes and its reading of
 * HubSpot's answers are under test too.
 */

export interface FakeHubSpotAccount {
  hubId: number;
  domain: string;
  user: string;
  /** What the grant covers. */
  scopes: readonly string[];
}

export function hubAccount(hubId: number, over: Partial<FakeHubSpotAccount> = {}): FakeHubSpotAccount {
  return { hubId, domain: `hub-${hubId}.example`, user: `admin@hub-${hubId}.example`, scopes: HUBSPOT_SCOPES, ...over };
}

const TOKEN = 'https://api.hubapi.com/oauth/2026-09/token';
const API = 'https://api.hubapi.com';
const STANDARD = ['firstname', 'lastname', 'phone', 'mobilephone', 'email', 'hs_searchable_calculated_phone_number', 'hs_searchable_calculated_mobile_number'];

export interface FakeContact {
  id: string;
  hubId: number;
  properties: Record<string, string>;
  /** How many times it was written after it was created. */
  updates: number;
}

export class FakeHubSpot {
  private codes = new Map<string, FakeHubSpotAccount>();
  private refreshTokens = new Map<string, FakeHubSpotAccount>();
  private accessTokens = new Map<string, FakeHubSpotAccount>();
  private n = 0;
  revoked: string[] = [];
  requests: { url: string; body: string; authorization: string | null }[] = [];
  /** Set to make one endpoint answer 500: `token`, `introspect`, `revoke`. */
  down = new Set<string>();
  issueRefreshToken = true;
  /** A refresh answers a new refresh token and stops honouring the old one. */
  rotateOnRefresh = false;

  contacts: FakeContact[] = [];
  /** Per account: the custom properties that exist, and the groups. */
  properties = new Map<number, Set<string>>();
  groups = new Map<number, Set<string>>();
  /** Answer the next n contact writes or searches with this status. */
  failCrm: { status: number; times: number; retryAfter?: string; body?: Record<string, unknown> } | null = null;
  /** The next n contact writes or searches get no answer at all: the request throws this. */
  dropCrm: { error: Error; times: number } | null = null;

  /** The account's contact lists, with their members in record-id order as HubSpot pages them. */
  lists: { id: string; hubId: number; name: string; processingType: string; objectTypeId: string; members: string[] }[] = [];

  /** A list the business made in HubSpot. */
  seedList(account: FakeHubSpotAccount, name: string, members: FakeContact[], over: { processingType?: string; objectTypeId?: string } = {}): { id: string; members: string[] } {
    const list = { id: String(700 + ++this.n), hubId: account.hubId, name, processingType: over.processingType ?? 'MANUAL', objectTypeId: over.objectTypeId ?? '0-1', members: members.map((m) => m.id).sort((x, y) => Number(x) - Number(y)) };
    this.lists.push(list);
    return list;
  }

  deleteList(id: string): void {
    this.lists = this.lists.filter((l) => l.id !== id);
  }

  /** A contact the business already had in HubSpot. */
  seedContact(account: FakeHubSpotAccount, properties: Record<string, string>): FakeContact {
    const contact = { id: String(9000 + ++this.n), hubId: account.hubId, properties: { ...properties }, updates: 0 };
    this.contacts.push(contact);
    return contact;
  }

  contactsOf(account: FakeHubSpotAccount): FakeContact[] {
    return this.contacts.filter((c) => c.hubId === account.hubId);
  }

  deleteContact(id: string): void {
    this.contacts = this.contacts.filter((c) => c.id !== id);
  }

  crmRequests(): { url: string; body: string }[] {
    return this.requests.filter((r) => r.url.startsWith(`${API}/crm/`));
  }

  private crm(input: string, method: string, body: string, account: FakeHubSpotAccount, answer: (status: number, json?: unknown, headers?: Record<string, string>) => Response): Response {
    const path = input.slice(API.length);
    const known = this.properties.get(account.hubId) ?? new Set<string>();
    const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    if (path === '/crm/v3/properties/contacts/groups') {
      const groups = this.groups.get(account.hubId) ?? new Set<string>();
      this.groups.set(account.hubId, groups);
      if (groups.has(String(parsed.name))) return answer(409, { status: 'error', category: 'CONFLICT' });
      groups.add(String(parsed.name));
      return answer(201, parsed);
    }
    if (path === '/crm/v3/properties/contacts') {
      this.properties.set(account.hubId, known);
      if (known.has(String(parsed.name))) return answer(409, { status: 'error', category: 'CONFLICT' });
      known.add(String(parsed.name));
      return answer(201, parsed);
    }
    if (this.dropCrm && this.dropCrm.times > 0) {
      this.dropCrm.times -= 1;
      throw this.dropCrm.error;
    }
    if (this.failCrm && this.failCrm.times > 0) {
      this.failCrm.times -= 1;
      return answer(this.failCrm.status, { status: 'error', ...this.failCrm.body }, this.failCrm.retryAfter ? { 'retry-after': this.failCrm.retryAfter } : {});
    }
    if (path.startsWith('/crm/lists/')) {
      if (!account.scopes.includes('crm.lists.read')) return answer(403, { status: 'error', category: 'MISSING_SCOPES', message: 'This app hasn\'t been granted all required scopes' });
      const mine = this.lists.filter((l) => l.hubId === account.hubId);
      const view = (l: (typeof mine)[number]) => ({ listId: l.id, name: l.name, objectTypeId: l.objectTypeId, processingType: l.processingType, processingStatus: 'COMPLETE', listVersion: 1 });
      if (path === '/crm/lists/2026-09/search' && method === 'POST') {
        const wanted = String(parsed.query ?? '').toLowerCase();
        const types = (parsed.processingTypes as string[] | undefined) ?? [];
        const found = mine.filter((l) => l.name.toLowerCase().includes(wanted) && (!parsed.objectTypeId || l.objectTypeId === parsed.objectTypeId) && (types.length === 0 || types.includes(l.processingType)));
        const count = Number(parsed.count ?? 20);
        const offset = Number(parsed.offset ?? 0);
        const pageOf = found.slice(offset, offset + count);
        return answer(200, { total: found.length, offset: offset + pageOf.length, hasMore: offset + pageOf.length < found.length, lists: pageOf.map((l) => ({ ...view(l), additionalProperties: { hs_list_size: String(l.members.length) } })) });
      }
      const members = /^\/crm\/lists\/2026-09\/(\d+)\/memberships\?(.*)$/.exec(path);
      if (members && method === 'GET') {
        const list = mine.find((l) => l.id === members[1]);
        if (!list) return answer(404, { status: 'error', category: 'OBJECT_NOT_FOUND' });
        const query = new URLSearchParams(members[2]);
        const limit = Number(query.get('limit') ?? 100);
        const start = query.get('after') ? Number(query.get('after')) : 0;
        const ids = list.members.slice(start, start + limit);
        const end = start + ids.length;
        return answer(200, { results: ids.map((recordId) => ({ recordId, membershipTimestamp: '2026-12-01T00:00:00.000Z' })), ...(end < list.members.length ? { paging: { next: { after: String(end) } } } : {}) });
      }
      const one = /^\/crm\/lists\/2026-09\/(\d+)$/.exec(path);
      if (one && method === 'GET') {
        const list = mine.find((l) => l.id === one[1]);
        if (!list) return answer(404, { status: 'error', category: 'OBJECT_NOT_FOUND' });
        return answer(200, { list: { ...view(list), size: list.members.length } });
      }
    }
    if (path === '/crm/v3/objects/contacts/batch/read' && method === 'POST') {
      const inputs = (parsed.inputs as { id: string }[]).map((i) => i.id);
      const wanted = parsed.properties as string[];
      const found = this.contactsOf(account).filter((c) => inputs.includes(c.id));
      const results = found.map((c) => ({ id: c.id, properties: Object.fromEntries(wanted.map((name) => [name, c.properties[name] ?? null])) }));
      // HubSpot answers 207 with the ones it has when some are gone.
      return answer(found.length < inputs.length ? 207 : 200, { status: 'COMPLETE', results, ...(found.length < inputs.length ? { numErrors: 1, errors: [{ status: 'error', category: 'OBJECT_NOT_FOUND' }] } : {}) });
    }
    const unknown = (properties: Record<string, string>) => Object.keys(properties).filter((name) => !STANDARD.includes(name) && !known.has(name));
    if (path === '/crm/objects/2026-09/contacts/search') {
      const groups = parsed.filterGroups as { filters: { propertyName: string; operator: string; value: string }[] }[];
      const national = (c: FakeContact, name: string) => (c.properties[name] ?? '').replace(/\D/g, '').slice(-10);
      const held = (c: FakeContact, name: string) =>
        name === 'hs_searchable_calculated_phone_number' ? national(c, 'phone') : name === 'hs_searchable_calculated_mobile_number' ? national(c, 'mobilephone') : (c.properties[name] ?? '').toLowerCase();
      const results = this.contactsOf(account)
        .filter((c) => groups.some((g) => g.filters.every((f) => f.operator === 'EQ' && held(c, f.propertyName) !== '' && held(c, f.propertyName) === f.value.toLowerCase())))
        .slice(0, Number(parsed.limit ?? 10));
      return answer(200, { total: results.length, results: results.map((c) => ({ id: c.id, properties: Object.fromEntries((parsed.properties as string[]).map((name) => [name, c.properties[name] ?? null])) })) });
    }
    if (path === '/crm/v3/objects/contacts' && method === 'POST') {
      const properties = parsed.properties as Record<string, string>;
      if (unknown(properties).length) return answer(400, { status: 'error', category: 'VALIDATION_ERROR', message: 'PROPERTY_DOESNT_EXIST' });
      if (properties.email && this.contactsOf(account).some((c) => c.properties.email?.toLowerCase() === properties.email!.toLowerCase())) return answer(409, { status: 'error', category: 'CONFLICT' });
      const contact = { id: String(9000 + ++this.n), hubId: account.hubId, properties: { ...properties }, updates: 0 };
      this.contacts.push(contact);
      return answer(201, { id: contact.id, properties });
    }
    const byId = /^\/crm\/v3\/objects\/contacts\/(\d+)$/.exec(path);
    if (byId && method === 'PATCH') {
      const contact = this.contactsOf(account).find((c) => c.id === byId[1]);
      if (!contact) return answer(404, { status: 'error', category: 'OBJECT_NOT_FOUND' });
      const properties = parsed.properties as Record<string, string>;
      if (unknown(properties).length) return answer(400, { status: 'error', category: 'VALIDATION_ERROR', message: 'PROPERTY_DOESNT_EXIST' });
      Object.assign(contact.properties, properties);
      contact.updates += 1;
      return answer(200, { id: contact.id, properties: contact.properties });
    }
    return answer(404, { status: 'error', message: `no fake for ${path}` });
  }

  codeFor(account: FakeHubSpotAccount): string {
    const code = `code-${++this.n}`;
    this.codes.set(code, account);
    return code;
  }

  /** The owner removed the app in HubSpot: every token of the account stops working. */
  uninstall(account: FakeHubSpotAccount): void {
    for (const [token, owner] of this.refreshTokens) if (owner.hubId === account.hubId) this.refreshTokens.delete(token);
    for (const [token, owner] of this.accessTokens) if (owner.hubId === account.hubId) this.accessTokens.delete(token);
  }

  honours(refreshToken: string): boolean {
    return this.refreshTokens.has(refreshToken);
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    this.requests.push({ url: input, body, authorization: headers.get('authorization') });
    const form = new URLSearchParams(body);
    const answer = (status: number, json?: unknown, extra: Record<string, string> = {}) =>
      new Response(json === undefined ? null : JSON.stringify(json), { status, headers: { 'content-type': 'application/json', ...extra } });
    const badToken = () => answer(400, { error: 'invalid_grant', error_description: 'refresh token is invalid, expired or revoked', status: 'BAD_REFRESH_TOKEN', message: 'refresh token is invalid, expired or revoked' });

    if (input === TOKEN) {
      if (this.down.has('token')) return answer(500, { status: 'error' });
      const grant = form.get('grant_type');
      let account: FakeHubSpotAccount | undefined;
      let refreshToken: string | null = null;
      if (grant === 'authorization_code') {
        const code = form.get('code') ?? '';
        account = this.codes.get(code);
        this.codes.delete(code);
        if (!account) return answer(400, { error: 'invalid_grant', status: 'BAD_AUTH_CODE' });
        if (this.issueRefreshToken) {
          refreshToken = `refresh-${++this.n}`;
          this.refreshTokens.set(refreshToken, account);
        }
      } else if (grant === 'refresh_token') {
        const given = form.get('refresh_token') ?? '';
        account = this.refreshTokens.get(given);
        if (!account) return badToken();
        refreshToken = given;
        if (this.rotateOnRefresh) {
          this.refreshTokens.delete(given);
          refreshToken = `refresh-${++this.n}`;
          this.refreshTokens.set(refreshToken, account);
        }
      } else {
        return answer(400, { error: 'unsupported_grant_type' });
      }
      const accessToken = `access-${++this.n}`;
      this.accessTokens.set(accessToken, account);
      return answer(200, { token_type: 'bearer', access_token: accessToken, ...(refreshToken ? { refresh_token: refreshToken } : {}), hub_id: account.hubId, scopes: [...account.scopes], expires_in: 1800 });
    }

    if (input === `${TOKEN}/introspect`) {
      if (this.down.has('introspect')) return answer(500, { status: 'error' });
      const account = this.accessTokens.get(form.get('token') ?? '');
      if (!account) return answer(200, { active: false });
      return answer(200, { active: true, hub_id: account.hubId, hub_domain: account.domain, user: account.user, scopes: [...account.scopes], token_use: 'access_token', token_type: 'Bearer' });
    }

    if (input === `${TOKEN}/revoke`) {
      if (this.down.has('revoke')) return answer(500, { status: 'error' });
      const token = form.get('token') ?? '';
      if (!this.refreshTokens.delete(token)) return badToken();
      this.revoked.push(token);
      return answer(200);
    }

    if (input.startsWith(`${API}/crm/`)) {
      const account = this.accessTokens.get((headers.get('authorization') ?? '').replace(/^Bearer /, ''));
      if (!account) return answer(401, { status: 'error', category: 'INVALID_AUTHENTICATION' });
      return this.crm(input, init?.method ?? 'GET', body, account, answer);
    }

    return answer(404, { status: 'error', message: `no fake for ${input}` });
  };
}

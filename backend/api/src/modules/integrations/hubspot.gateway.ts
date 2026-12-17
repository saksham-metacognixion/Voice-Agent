import { Injectable } from '@nestjs/common';
import { HUBSPOT_SCOPES } from '@portal/schemas';
import { HubSpotConfig } from './hubspot.config';

const AUTH_URL = 'https://app.hubspot.com/oauth/authorize';
/** The dated OAuth API. `/oauth/v1` stops on 16 Feb 2027 and put tokens in URL paths. */
const OAUTH_URL = 'https://api.hubapi.com/oauth/2026-09/token';
const API_URL = 'https://api.hubapi.com';
/** The property group that holds what we write about a lead, and the only properties we overwrite. */
export const HUBSPOT_PROPERTY_GROUP = 'oraly';
export const HUBSPOT_OWN_PROPERTIES = [
  { name: 'oraly_funnel', label: 'Oraly funnel', type: 'string', fieldType: 'text' },
  { name: 'oraly_stage', label: 'Oraly stage', type: 'string', fieldType: 'text' },
  { name: 'oraly_lead_status', label: 'Oraly lead status', type: 'string', fieldType: 'text' },
  { name: 'oraly_lost_reason', label: 'Oraly lost reason', type: 'string', fieldType: 'text' },
  { name: 'oraly_stage_changed_at', label: 'Oraly stage changed at', type: 'datetime', fieldType: 'date' },
  {
    name: 'oraly_do_not_call',
    label: 'Oraly do not call',
    type: 'bool',
    fieldType: 'booleancheckbox',
    options: [
      { label: 'Yes', value: 'true', displayOrder: 0 },
      { label: 'No', value: 'false', displayOrder: 1 },
    ],
  },
] as const;
/** The standard contact fields we read to match a lead and fill only when empty. */
export const HUBSPOT_STANDARD_PROPERTIES = ['firstname', 'lastname', 'phone', 'email'] as const;
/** More matches than one are all the same answer, so no more are asked for. */
const SEARCH_LIMIT = 3;

/** One request to HubSpot never holds a customer's request longer than this. */
export const HUBSPOT_TIMEOUT_MS = 8_000;

/** HubSpot refused the grant itself: the app was removed from the account, or the token revoked. The owner connects again. */
export class HubSpotGrantRevoked extends Error {
  constructor() {
    super('the HubSpot account refused the stored grant');
  }
}

/** HubSpot did not give a usable answer: a timeout, a 5xx, a 429, a body we cannot read. Never carries the body. */
export class HubSpotUnavailable extends Error {
  constructor(
    readonly step: string,
    readonly status: number | null,
    /** How long HubSpot asked us to wait, when it said. */
    readonly retryAfterMs: number | null = null,
    /** A short word for the cause (`errorWords`): HubSpot's error category, or the kind of network failure. */
    readonly detail: string | null = null,
  ) {
    super(`hubspot ${step} failed${status === null ? '' : ` with HTTP ${status}`}${detail ? ` (${detail})` : ''}`);
  }
}

/** HubSpot refused the request itself (a 4xx that a retry will not change). Never carries the body. */
export class HubSpotRejected extends Error {
  constructor(
    readonly step: string,
    readonly status: number,
    /** HubSpot's error category, when it gave one (`errorWords`). */
    readonly detail: string | null = null,
  ) {
    super(`hubspot ${step} was refused with HTTP ${status}${detail ? ` (${detail})` : ''}`);
  }
}

export interface HubSpotContact {
  id: string;
  /** The standard fields as HubSpot holds them; an empty one is null. */
  properties: Record<string, string | null>;
}

/** What a contact is brought in with: the standard fields and the mobile number, the phone when `phone` is empty. */
export const HUBSPOT_IMPORT_PROPERTIES = ['firstname', 'lastname', 'email', 'phone', 'mobilephone'] as const;
/** Lists one search answers at most. An account with more is searched by name. */
export const HUBSPOT_LISTS_PAGE = 100;
/** Contacts one batch read takes. */
export const HUBSPOT_BATCH_READ_MAX = 100;
/** HubSpot's object type id for contacts: the only lists we show. */
const CONTACT_OBJECT_TYPE = '0-1';
const LIST_KINDS: Record<string, 'manual' | 'dynamic' | 'snapshot'> = { MANUAL: 'manual', DYNAMIC: 'dynamic', SNAPSHOT: 'snapshot' };

export interface HubSpotListSummary {
  id: string;
  name: string;
  kind: 'manual' | 'dynamic' | 'snapshot';
  /** Members, when HubSpot said. */
  size: number | null;
}

export interface HubSpotListMembers {
  /** Contact ids, in the list's own order (by record id). */
  ids: string[];
  /** Where the next page starts; null at the end of the list. */
  next: string | null;
}

export interface ContactLookup {
  email: string | null;
  /** The number as we hold it, E.164. */
  phone: string | null;
  /** The same number without its country code: HubSpot's searchable phone fields hold only that. */
  nationalPhone: string | null;
}

export interface HubSpotTokens {
  accessToken: string;
  /** HubSpot answers one on the exchange and on every refresh; the newest is the one to keep. */
  refreshToken: string | null;
  /** The account the grant is for. Null when the answer did not say. */
  hubId: string | null;
  /** What was actually granted, not what was asked. */
  scopes: string[];
}

export interface HubSpotAccount {
  hubId: string;
  /** The account's domain, as HubSpot shows it. */
  domain: string | null;
  /** The person who approved the connection. */
  userEmail: string | null;
  scopes: string[];
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The only code that talks to HubSpot (ADR 0055), as `GoogleCalendarGateway` is for Google.
 * Plain HTTPS, no SDK. A token goes out in a form body or an Authorization header, never in
 * a URL, and no error carries a response body.
 */
@Injectable()
export class HubSpotGateway {
  /** A seam for the tests. */
  protected fetch: FetchLike = (input, init) => fetch(input, init);

  constructor(private readonly config: HubSpotConfig) {}

  get configured(): boolean {
    return this.config.configured;
  }

  /** Where the owner is sent. Every scope is required, so none is passed as optional. */
  authUrl(state: string): string {
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      scope: HUBSPOT_SCOPES.join(' '),
      state,
    }).toString();
    return url.toString();
  }

  async exchangeCode(code: string): Promise<HubSpotTokens> {
    return this.token('exchange', { grant_type: 'authorization_code', code, redirect_uri: this.config.redirectUri });
  }

  /** A fresh access token (30 minutes). Throws `HubSpotGrantRevoked` when the grant is gone. */
  async refresh(refreshToken: string): Promise<HubSpotTokens> {
    return this.token('refresh', { grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  private async token(step: 'exchange' | 'refresh', params: Record<string, string>): Promise<HubSpotTokens> {
    const res = await this.send(step, OAUTH_URL, this.form(params));
    const body = await json(res);
    if (!res.ok) {
      // The one answer that means "this grant is finished". HubSpot's docs give the body, not the status.
      const finished = res.status >= 400 && res.status < 500 && (body?.error === 'invalid_grant' || body?.status === 'BAD_REFRESH_TOKEN');
      if (step === 'refresh' && finished) throw new HubSpotGrantRevoked();
      throw new HubSpotUnavailable(step, res.status, null, errorWords(body?.error, body?.status));
    }
    if (typeof body?.access_token !== 'string' || !body.access_token) throw new HubSpotUnavailable(step, res.status, null, UNREADABLE);
    return {
      accessToken: body.access_token,
      refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
      hubId: accountId(body.hub_id),
      scopes: scopeList(body.scopes),
    };
  }

  /** The account behind an access token. Null when HubSpot gives no usable answer; never throws. */
  async account(accessToken: string): Promise<HubSpotAccount | null> {
    try {
      const res = await this.send('introspect', `${OAUTH_URL}/introspect`, this.form({ token: accessToken, token_type_hint: 'access_token' }));
      const body = await json(res);
      const hubId = accountId(body?.hub_id);
      if (!res.ok || !hubId || body?.active === false) return null;
      return {
        hubId,
        domain: text(body?.hub_domain),
        userEmail: text(body?.user),
        scopes: scopeList(body?.scopes),
      };
    } catch {
      return null;
    }
  }

  /**
   * Deletes a refresh token at HubSpot. It does not remove the app from the account: the
   * owner does that in HubSpot. True = HubSpot no longer honours the token (deleted now, or
   * already unknown to it). False = HubSpot could not be told.
   */
  async revoke(refreshToken: string): Promise<boolean> {
    try {
      const res = await this.send('revoke', `${OAUTH_URL}/revoke`, this.form({ token: refreshToken, token_type_hint: 'refresh_token' }));
      if (res.ok) return true;
      const body = await json(res);
      return res.status >= 400 && res.status < 500 && (body?.error === 'invalid_grant' || body?.status === 'BAD_REFRESH_TOKEN');
    } catch {
      return false;
    }
  }

  private form(params: Record<string, string>): RequestInit {
    return {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: this.config.clientId, client_secret: this.config.clientSecret }).toString(),
    };
  }

  /**
   * The contacts a lead could be: by email when it has one, else by phone. At most
   * `SEARCH_LIMIT`; two or more mean "ambiguous" to the caller. A contact created a moment ago
   * may not be found yet (HubSpot's search lags its writes).
   */
  async findContacts(accessToken: string, lookup: ContactLookup): Promise<HubSpotContact[]> {
    const eq = (propertyName: string, value: string) => ({ filters: [{ propertyName, operator: 'EQ', value }] });
    const filterGroups = lookup.email
      ? [eq('email', lookup.email)]
      : [
          ...(lookup.phone ? [eq('phone', lookup.phone), eq('mobilephone', lookup.phone)] : []),
          ...(lookup.nationalPhone ? [eq('hs_searchable_calculated_phone_number', lookup.nationalPhone), eq('hs_searchable_calculated_mobile_number', lookup.nationalPhone)] : []),
        ];
    if (filterGroups.length === 0) return [];
    const res = await this.api('search', accessToken, 'POST', '/crm/objects/2026-09/contacts/search', { filterGroups, properties: HUBSPOT_STANDARD_PROPERTIES, limit: SEARCH_LIMIT });
    if (!res.ok) throw await refusal('search', res);
    const body = await json(res);
    const results = Array.isArray(body?.results) ? body.results : null;
    if (!results) throw new HubSpotUnavailable('search', res.status, null, UNREADABLE);
    return results.flatMap((r) => {
      const row = r as { id?: unknown; properties?: unknown };
      const id = text(row.id);
      if (!id) return [];
      const held = row.properties && typeof row.properties === 'object' ? (row.properties as Record<string, unknown>) : {};
      return [{ id, properties: Object.fromEntries(HUBSPOT_STANDARD_PROPERTIES.map((name) => [name, text(held[name])])) }];
    });
  }

  /** A new contact; its id. A 409 (the email is already a contact's) is retried by the caller, whose next search finds it. */
  async createContact(accessToken: string, properties: Record<string, string>): Promise<string> {
    const res = await this.api('create', accessToken, 'POST', '/crm/v3/objects/contacts', { properties });
    if (res.status === 409) throw new HubSpotUnavailable('create', 409, null, 'CONFLICT');
    if (!res.ok) throw await refusal('create', res);
    const id = text((await json(res))?.id);
    if (!id) throw new HubSpotUnavailable('create', res.status, null, UNREADABLE);
    return id;
  }

  /** Writes onto a contact we hold the id of. `gone`: HubSpot has no such contact any more. */
  async updateContact(accessToken: string, id: string, properties: Record<string, string>): Promise<'updated' | 'gone'> {
    if (!/^\d{1,20}$/.test(id)) return 'gone';
    const res = await this.api('update', accessToken, 'PATCH', `/crm/v3/objects/contacts/${id}`, { properties });
    if (res.status === 404) return 'gone';
    if (!res.ok) throw await refusal('update', res);
    return 'updated';
  }

  /** Our property group and properties on contacts. Safe to repeat: one that exists answers 409. */
  async ensureContactProperties(accessToken: string): Promise<void> {
    const made = async (step: string, path: string, body: unknown) => {
      const res = await this.api(step, accessToken, 'POST', path, body);
      if (!res.ok && res.status !== 409) throw await refusal(step, res);
    };
    await made('property group', '/crm/v3/properties/contacts/groups', { name: HUBSPOT_PROPERTY_GROUP, label: 'Oraly' });
    for (const property of HUBSPOT_OWN_PROPERTIES) await made('property', '/crm/v3/properties/contacts', { ...property, groupName: HUBSPOT_PROPERTY_GROUP });
  }

  /**
   * The account's contact lists, by name when `query` is given. One page: `more` says the
   * account has others. Needs the lists permission (`HUBSPOT_IMPORT_SCOPE`).
   */
  async searchLists(accessToken: string, query: string | null): Promise<{ lists: HubSpotListSummary[]; more: boolean }> {
    const res = await this.api('lists', accessToken, 'POST', '/crm/lists/2026-09/search', {
      ...(query ? { query } : {}),
      objectTypeId: CONTACT_OBJECT_TYPE,
      processingTypes: Object.keys(LIST_KINDS),
      additionalProperties: ['hs_list_size'],
      listIds: [],
      count: HUBSPOT_LISTS_PAGE,
      offset: 0,
    });
    if (!res.ok) throw await refusal('lists', res);
    const body = await json(res);
    const rows = Array.isArray(body?.lists) ? body.lists : null;
    if (!rows) throw new HubSpotUnavailable('lists', res.status, null, UNREADABLE);
    return { lists: rows.flatMap((row) => listSummary(row) ?? []), more: body?.hasMore === true };
  }

  /** One contact list. Null: HubSpot has no such list (deleted, or a list of another object). */
  async list(accessToken: string, listId: string): Promise<HubSpotListSummary | null> {
    if (!/^\d{1,20}$/.test(listId)) return null;
    const res = await this.api('list', accessToken, 'GET', `/crm/lists/2026-09/${listId}`, undefined);
    if (res.status === 404) return null;
    if (!res.ok) throw await refusal('list', res);
    const body = await json(res);
    return listSummary(body?.list);
  }

  /** One page of a list's members. Null: the list is gone. */
  async listMembers(accessToken: string, listId: string, after: string | null, limit: number): Promise<HubSpotListMembers | null> {
    if (!/^\d{1,20}$/.test(listId)) return null;
    const query = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
    const res = await this.api('members', accessToken, 'GET', `/crm/lists/2026-09/${listId}/memberships?${query.toString()}`, undefined);
    if (res.status === 404) return null;
    if (!res.ok) throw await refusal('members', res);
    const body = await json(res);
    const results = Array.isArray(body?.results) ? body.results : null;
    if (!results) throw new HubSpotUnavailable('members', res.status, null, UNREADABLE);
    const paging = body?.paging as { next?: { after?: unknown } } | undefined;
    return {
      ids: results.flatMap((r) => {
        const id = recordId((r as { recordId?: unknown }).recordId);
        return id ? [id] : [];
      }),
      next: text(paging?.next?.after),
    };
  }

  /**
   * The contacts behind ids, `HUBSPOT_BATCH_READ_MAX` at most. One HubSpot no longer has is
   * simply absent from the answer (it answers 207 for a partly found batch).
   */
  async readContacts(accessToken: string, ids: readonly string[]): Promise<HubSpotContact[]> {
    const inputs = ids.filter((id) => /^\d{1,20}$/.test(id)).slice(0, HUBSPOT_BATCH_READ_MAX);
    if (inputs.length === 0) return [];
    const res = await this.api('read', accessToken, 'POST', '/crm/v3/objects/contacts/batch/read', {
      properties: HUBSPOT_IMPORT_PROPERTIES,
      propertiesWithHistory: [],
      inputs: inputs.map((id) => ({ id })),
    });
    if (!res.ok) throw await refusal('read', res);
    const body = await json(res);
    const results = Array.isArray(body?.results) ? body.results : null;
    if (!results) throw new HubSpotUnavailable('read', res.status, null, UNREADABLE);
    return results.flatMap((r) => {
      const row = r as { id?: unknown; properties?: unknown };
      const id = recordId(row.id);
      if (!id) return [];
      const held = row.properties && typeof row.properties === 'object' ? (row.properties as Record<string, unknown>) : {};
      return [{ id, properties: Object.fromEntries(HUBSPOT_IMPORT_PROPERTIES.map((name) => [name, text(held[name])])) }];
    });
  }

  private api(step: string, accessToken: string, method: string, path: string, body: unknown): Promise<Response> {
    return this.send(step, `${API_URL}${path}`, { method, headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  private async send(step: string, url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout(HUBSPOT_TIMEOUT_MS) });
    } catch (error) {
      throw new HubSpotUnavailable(step, null, null, networkWord(error));
    }
  }
}

/** Statuses a later try can change: too many requests, a locked record, an account being moved, HubSpot's own faults. A 401 on a token minted a moment ago is HubSpot's to sort out too. */
const RETRYABLE = new Set([401, 408, 423, 429, 477]);

async function refusal(step: string, res: Response): Promise<Error> {
  const body = await json(res);
  // `policyName` tells a burst limit from the daily one on a 429.
  const detail = errorWords(body?.category, body?.subCategory, body?.errorType, body?.policyName);
  if (res.status >= 500 || RETRYABLE.has(res.status)) {
    const seconds = Number(res.headers.get('retry-after'));
    return new HubSpotUnavailable(step, res.status, Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3_600) * 1000 : null, detail);
  }
  return new HubSpotRejected(step, res.status, detail);
}

/** HubSpot answered, and the answer was not what the request returns. */
const UNREADABLE = 'unreadable_answer';

/**
 * The parts of an error answer that are safe to keep: single machine words such as
 * `VALIDATION_ERROR` or `RATE_LIMITS`. HubSpot's `message` quotes the values it refused (a
 * contact's email, a phone number), so a sentence, or anything that is not one word, is dropped.
 */
export function errorWords(...values: unknown[]): string | null {
  const words = [...new Set(values.filter((v): v is string => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(v)))];
  return words.length ? words.join('/').slice(0, 120) : null;
}

/** Why no answer came: our own deadline, or the socket's error code (`ECONNRESET`, `ENOTFOUND`). */
function networkWord(error: unknown): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  const code = error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined;
  return errorWords(code) ?? 'network';
}

/** A record id as HubSpot sends it: digits, as a string or a number. */
function recordId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? value : null;
}

/** Null for anything that is not a contact list we can name. */
function listSummary(value: unknown): HubSpotListSummary | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const id = recordId(row.listId);
  const name = text(row.name);
  const kind = typeof row.processingType === 'string' ? LIST_KINDS[row.processingType] : undefined;
  if (!id || !name || !kind || (row.objectTypeId !== undefined && row.objectTypeId !== CONTACT_OBJECT_TYPE)) return null;
  const extra = row.additionalProperties && typeof row.additionalProperties === 'object' ? (row.additionalProperties as Record<string, unknown>).hs_list_size : undefined;
  const size = Number(row.size ?? extra);
  return { id, name, kind, size: (row.size ?? extra) !== undefined && Number.isSafeInteger(size) && size >= 0 ? size : null };
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** HubSpot sends the account id as a number; a string is accepted too. */
function accountId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? value : null;
}

function scopeList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((s): s is string => typeof s === 'string' && s !== '');
  return typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : [];
}

async function json(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

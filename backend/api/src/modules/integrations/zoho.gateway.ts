import { Injectable } from '@nestjs/common';
import { ZOHO_SCOPES } from '@portal/schemas';
import { errorWords } from './hubspot.gateway';
import { ZOHO_OWN_FIELDS, ZOHO_STANDARD_FIELDS, type ZohoLookup, type ZohoOwnFields, zohoMatches } from './zoho-lead';
import { ZOHO_AUTH_URL, type ZohoRegion, zohoAccountsUrl, zohoApiDomain } from './zoho-regions';
import { ZohoConfig } from './zoho.config';

const API_VERSION = 'v8';

/** One request to Zoho never holds a customer's request longer than this. */
export const ZOHO_TIMEOUT_MS = 8_000;

/** Zoho refused the grant itself: the person revoked our access, or the token is gone. The owner connects again. */
export class ZohoGrantRevoked extends Error {
  constructor() {
    super('the Zoho account refused the stored grant');
  }
}

/** Zoho did not give a usable answer: a timeout, a 5xx, a throttle, a body we cannot read. Never carries the body. */
export class ZohoUnavailable extends Error {
  constructor(
    readonly step: string,
    readonly status: number | null,
    /** A short word for the cause (`errorWords`): Zoho's error code, or the kind of network failure. */
    readonly detail: string | null = null,
    /** How long Zoho asked us to wait, when it said. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(`zoho ${step} failed${status === null ? '' : ` with HTTP ${status}`}${detail ? ` (${detail})` : ''}`);
  }
}

/** Zoho refused the request itself, in a way a retry will not change. Never carries the body. */
export class ZohoRejected extends Error {
  constructor(
    readonly step: string,
    readonly status: number,
    /** Zoho's error code (`errorWords`). */
    readonly detail: string | null = null,
  ) {
    super(`zoho ${step} was refused with HTTP ${status}${detail ? ` (${detail})` : ''}`);
  }
}

export type { ZohoOwnFields } from './zoho-lead';

/** What a write to a lead carries: text, our one checkbox, or null to clear a field. */
export type ZohoValues = Record<string, string | boolean | null>;

export interface ZohoLead {
  id: string;
  /** The standard fields as Zoho holds them; an empty one is null. */
  fields: Record<string, string | null>;
}

/** A search no lead can match: the reserved `.invalid` domain is never a real address. */
export const ZOHO_CHECK_LOOKUP: ZohoLookup = { email: 'connection-check@oraly.invalid', phone: null, nationalPhone: null };
/** Results one search asks for. Zoho's search is loose, so more come back than match; they are narrowed here. */
const SEARCH_PAGE = 50;
/** Zoho answers `page` for the first 2,000 records of a request, and only a page token past them. */
const PAGED_BY_NUMBER = 2_000;

/** A view of the Leads module. */
export interface ZohoViewRow {
  id: string;
  name: string;
}
/** Zoho makes five fields a request at most. */
const FIELDS_PER_REQUEST = 5;

export interface ZohoTokens {
  accessToken: string;
  /** Only the code exchange answers one; a refresh never does. */
  refreshToken: string | null;
  /** Where this account's API is asked, already checked against the region's own hosts. Null when Zoho named another. */
  apiDomain: string | null;
  /** Seconds the access token is good for. */
  expiresInS: number;
  /** What was granted, when Zoho said; empty when the answer did not. */
  scopes: string[];
}

export interface ZohoOrg {
  id: string;
  /** The organisation's name as Zoho shows it. */
  name: string | null;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The only code that talks to Zoho (ADR 0056), as `HubSpotGateway` is for HubSpot. Plain
 * HTTPS, no SDK. The client secret and the refresh token go out in a form body and the access
 * token in an Authorization header; no error carries a response body.
 *
 * Every address comes from `zoho-regions.ts`, never from a request.
 */
@Injectable()
export class ZohoGateway {
  /** A seam for the tests: how many records Zoho pages by number. */
  protected pagedByNumber = PAGED_BY_NUMBER;
  /** A seam for the tests. */
  protected fetch: FetchLike = (input, init) => fetch(input, init);

  constructor(private readonly config: ZohoConfig) {}

  get configured(): boolean {
    return this.config.configured;
  }

  /**
   * Where the owner is sent. `access_type=offline` is what makes Zoho issue a refresh token,
   * and `prompt=consent` makes it issue one on a repeat sign-in as well.
   */
  authUrl(state: string): string {
    const url = new URL(ZOHO_AUTH_URL);
    url.search = new URLSearchParams({
      scope: ZOHO_SCOPES.join(','),
      client_id: this.config.clientId,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      redirect_uri: this.config.redirectUri,
      state,
    }).toString();
    return url.toString();
  }

  async exchangeCode(region: ZohoRegion, code: string): Promise<ZohoTokens> {
    return this.token('exchange', region, { grant_type: 'authorization_code', code, redirect_uri: this.config.redirectUri });
  }

  /** A fresh access token (one hour). Throws `ZohoGrantRevoked` when the grant is gone. */
  async refresh(region: ZohoRegion, refreshToken: string): Promise<ZohoTokens> {
    return this.token('refresh', region, { grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  private async token(step: 'exchange' | 'refresh', region: ZohoRegion, params: Record<string, string>): Promise<ZohoTokens> {
    const res = await this.send(step, `${zohoAccountsUrl(region)}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: this.config.clientId, client_secret: this.config.secretFor(region) }).toString(),
    });
    const body = await json(res);
    // Zoho answers a refused token request with HTTP 200 and an `error` in the body.
    const refused = typeof body?.error === 'string' ? body.error : null;
    if (!res.ok || refused) {
      // Zoho's word for a refresh token that is wrong or revoked. On the exchange the same word is a spent code.
      if (step === 'refresh' && refused === 'invalid_code') throw new ZohoGrantRevoked();
      throw new ZohoUnavailable(step, res.status, errorWords(refused?.replace(/\s+/g, '_')));
    }
    if (typeof body?.access_token !== 'string' || !body.access_token) throw new ZohoUnavailable(step, res.status, UNREADABLE);
    const seconds = Number(body.expires_in);
    return {
      accessToken: body.access_token,
      refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
      apiDomain: zohoApiDomain(region, body.api_domain),
      expiresInS: Number.isFinite(seconds) && seconds > 0 ? seconds : 3_600,
      scopes: typeof body.scope === 'string' ? body.scope.split(/[\s,]+/).filter(Boolean) : [],
    };
  }

  /** The organisation behind an access token. Null when Zoho gives no usable answer; never throws. */
  async org(apiDomain: string, accessToken: string): Promise<ZohoOrg | null> {
    try {
      const res = await this.send('org', `${apiDomain}/crm/${API_VERSION}/org`, { method: 'GET', headers: { authorization: `Zoho-oauthtoken ${accessToken}` } });
      const body = await json(res);
      const first: unknown = Array.isArray(body?.org) ? body.org[0] : null;
      if (!res.ok || !first || typeof first !== 'object') return null;
      const org = first as Record<string, unknown>;
      const id = typeof org.id === 'string' && /^\d{1,30}$/.test(org.id) ? org.id : typeof org.id === 'number' && Number.isSafeInteger(org.id) ? String(org.id) : null;
      return id ? { id, name: text(org.company_name) } : null;
    } catch {
      return null;
    }
  }

  /**
   * Deletes the grant at Zoho. True = it is gone. False = Zoho could not be told.
   *
   * The one request with a token in its address: Zoho documents the revoke only that way.
   * The token is dead once it answers, and no error or log of ours repeats the address.
   */
  async revoke(region: ZohoRegion, refreshToken: string): Promise<boolean> {
    try {
      const res = await this.send('revoke', `${zohoAccountsUrl(region)}/oauth/v2/token/revoke?${new URLSearchParams({ token: refreshToken }).toString()}`, { method: 'POST' });
      const body = await json(res);
      return res.ok && body?.status === 'success';
    } catch {
      return false;
    }
  }

  /**
   * The names our own fields have in this account, making the ones it lacks. Zoho chooses a
   * new field's API name itself and does not answer it, so the fields are read again after a
   * create. Safe to repeat. A field the account's edition will not let us add is left out
   * (`cannotAddFields`); any other refusal is thrown.
   */
  async ensureLeadFields(apiDomain: string, accessToken: string): Promise<ZohoOwnFields> {
    const held = await this.ownFields(apiDomain, accessToken);
    const missing = ZOHO_OWN_FIELDS.filter((field) => !held[field.key]);
    if (missing.length === 0) return held;
    for (let i = 0; i < missing.length; i += FIELDS_PER_REQUEST) {
      const fields = missing.slice(i, i + FIELDS_PER_REQUEST).map((field) => (field.type === 'text' ? { field_label: field.label, data_type: 'text', length: 255 } : { field_label: field.label, data_type: field.type }));
      const { res, body } = await this.api('field create', apiDomain, accessToken, 'POST', '/settings/fields?module=Leads', { fields });
      const refused = refusalOf('field create', res, body, 'fields');
      // Made a moment ago by another request of ours: the read below finds it.
      if (refused && !(refused instanceof ZohoRejected && refused.detail === 'DUPLICATE_DATA')) {
        // An earlier request of this loop may have made some: answer what the account holds now.
        if (refused instanceof ZohoRejected && cannotAddFields(refused.detail)) return this.ownFields(apiDomain, accessToken);
        throw refused;
      }
    }
    return this.ownFields(apiDomain, accessToken);
  }

  private async ownFields(apiDomain: string, accessToken: string): Promise<ZohoOwnFields> {
    const { res, body } = await this.api('fields', apiDomain, accessToken, 'GET', '/settings/fields?module=Leads');
    const refused = refusalOf('fields', res, body);
    if (refused) throw refused;
    const rows = Array.isArray(body?.fields) ? body.fields : null;
    if (!rows) throw new ZohoUnavailable('fields', res.status, UNREADABLE);
    const names: ZohoOwnFields = {};
    for (const row of rows) {
      const field = row as { api_name?: unknown; field_label?: unknown };
      const own = ZOHO_OWN_FIELDS.find((f) => f.label === text(field.field_label));
      const name = text(field.api_name);
      if (own && name && /^[A-Za-z][A-Za-z0-9_]{0,80}$/.test(name)) names[own.key] = name;
    }
    return names;
  }

  /**
   * The leads a person could be: by email when the lookup has one, else by phone. Zoho's
   * search answers records that merely contain the value, so each is held to the value
   * exactly (`zohoMatches`); two or more left mean "ambiguous" to the caller. Converted leads
   * are not searched. A lead made a moment ago may not be found yet (Zoho indexes behind its
   * writes), and "nothing found" is HTTP 204.
   */
  async findLeads(apiDomain: string, accessToken: string, lookup: ZohoLookup): Promise<ZohoLead[]> {
    // Zoho's phone search takes digits. The number without its country code is inside either way of writing it.
    const phone = (lookup.nationalPhone ?? lookup.phone ?? '').replace(/\D/g, '');
    if (!lookup.email && phone.length < 5) return [];
    const by: Record<string, string> = lookup.email ? { email: lookup.email } : { phone };
    const query = new URLSearchParams({ ...by, fields: ZOHO_STANDARD_FIELDS.join(','), per_page: String(SEARCH_PAGE) });
    const { res, body } = await this.api('search', apiDomain, accessToken, 'GET', `/Leads/search?${query.toString()}`);
    if (res.status === 204) return [];
    const refused = refusalOf('search', res, body);
    if (refused) throw refused;
    const rows = Array.isArray(body?.data) ? body.data : null;
    if (!rows) throw new ZohoUnavailable('search', res.status, UNREADABLE);
    return rows.flatMap((r) => {
      const row = r as Record<string, unknown>;
      const id = recordId(row.id);
      if (!id) return [];
      const fields = Object.fromEntries(ZOHO_STANDARD_FIELDS.map((name) => [name, text(row[name])]));
      return zohoMatches(lookup, fields) ? [{ id, fields }] : [];
    });
  }

  /** The views of the Leads module, as the business sees them in Zoho. */
  async leadViews(apiDomain: string, accessToken: string): Promise<ZohoViewRow[]> {
    const { res, body } = await this.api('views', apiDomain, accessToken, 'GET', '/settings/custom_views?module=Leads');
    if (res.status === 204) return [];
    const refused = refusalOf('views', res, body);
    if (refused) throw refused;
    const rows = Array.isArray(body?.custom_views) ? body.custom_views : null;
    if (!rows) throw new ZohoUnavailable('views', res.status, UNREADABLE);
    return rows.flatMap((r) => {
      const row = r as Record<string, unknown>;
      const id = recordId(row.id);
      const name = text(row.display_value) ?? text(row.name);
      return id && name ? [{ id, name: name.slice(0, 200) }] : [];
    });
  }

  /**
   * One page of a view's leads with their standard fields, and where the next page starts.
   * Converted leads are not in it (Zoho's default). Null: the view is not there any more.
   *
   * Zoho pages by number up to `PAGED_BY_NUMBER` records and by a token it hands out past
   * that. `capped`: there are more leads and Zoho gave no way to ask for them.
   */
  async viewLeads(apiDomain: string, accessToken: string, viewId: string, cursor: string | null, perPage: number): Promise<{ leads: ZohoLead[]; next: string | null; capped: boolean } | null> {
    if (!/^\d{1,30}$/.test(viewId)) return null;
    const token = cursor?.startsWith('t:') ? cursor.slice(2) : null;
    const page = cursor?.startsWith('p:') ? Number(cursor.slice(2)) : 1;
    if (!token && !(Number.isInteger(page) && page >= 1)) throw new ZohoUnavailable('view leads', null, 'bad_cursor');
    const query = new URLSearchParams({ cvid: viewId, fields: ZOHO_STANDARD_FIELDS.join(','), per_page: String(perPage), ...(token ? { page_token: token } : { page: String(page) }) });
    const { res, body } = await this.api('view leads', apiDomain, accessToken, 'GET', `/Leads?${query.toString()}`);
    if (res.status === 204) return { leads: [], next: null, capped: false };
    const refused = refusalOf('view leads', res, body);
    if (refused) {
      // Zoho's reference names no answer for a view that was deleted: the list of views says whether it was.
      if (refused instanceof ZohoRejected && !(await this.leadViews(apiDomain, accessToken)).some((v) => v.id === viewId)) return null;
      throw refused;
    }
    const rows = Array.isArray(body?.data) ? body.data : null;
    if (!rows) throw new ZohoUnavailable('view leads', res.status, UNREADABLE);
    const leads = rows.flatMap((r) => {
      const row = r as Record<string, unknown>;
      const id = recordId(row.id);
      return id ? [{ id, fields: Object.fromEntries(ZOHO_STANDARD_FIELDS.map((name) => [name, text(row[name])])) }] : [];
    });
    const info = (body?.info && typeof body.info === 'object' ? body.info : {}) as Record<string, unknown>;
    if (info.more_records !== true) return { leads, next: null, capped: false };
    const nextToken = text(info.next_page_token);
    if (!token && page * perPage < this.pagedByNumber) return { leads, next: `p:${page + 1}`, capped: false };
    return nextToken ? { leads, next: `t:${nextToken}`, capped: false } : { leads, next: null, capped: true };
  }

  /**
   * A new lead; its id. The account's own workflows run for it, as for a lead typed in.
   * `duplicateOf`: the account keeps a field unique (its email, say) and already holds a lead
   * with that value, which the search had not shown yet.
   */
  async createLead(apiDomain: string, accessToken: string, fields: ZohoValues): Promise<{ id: string } | { duplicateOf: string }> {
    const { res, body } = await this.api('create', apiDomain, accessToken, 'POST', '/Leads', { data: [fields] });
    const record = first(body, 'data');
    if (record?.code === 'DUPLICATE_DATA') {
      const existing = duplicateId(record.details);
      if (existing) return { duplicateOf: existing };
    }
    const refused = refusalOf('create', res, body, 'data');
    if (refused) throw refused;
    const id = recordId((record?.details as { id?: unknown } | undefined)?.id);
    if (!id) throw new ZohoUnavailable('create', res.status, UNREADABLE);
    return { id };
  }

  /** Writes onto a lead we hold the id of. `gone`: Zoho's Leads module has no such record (deleted, or converted). */
  async updateLead(apiDomain: string, accessToken: string, id: string, fields: ZohoValues): Promise<'updated' | 'gone'> {
    if (!/^\d{1,30}$/.test(id)) return 'gone';
    const { res, body } = await this.api('update', apiDomain, accessToken, 'PUT', `/Leads/${id}`, { data: [fields] });
    const record = first(body, 'data');
    if (res.status === 404 || (record?.code === 'INVALID_DATA' && namesTheId(record))) return 'gone';
    const refused = refusalOf('update', res, body, 'data');
    if (refused) throw refused;
    return 'updated';
  }

  /**
   * Whether a lead that can no longer be written was converted (to a contact, in Zoho) rather
   * than deleted: converted leads are found only when asked for.
   */
  async isConverted(apiDomain: string, accessToken: string, id: string): Promise<boolean> {
    if (!/^\d{1,30}$/.test(id)) return false;
    const query = new URLSearchParams({ criteria: `(id:equals:${id})`, converted: 'true', fields: 'id', per_page: '1' });
    const { res, body } = await this.api('converted', apiDomain, accessToken, 'GET', `/Leads/search?${query.toString()}`);
    if (res.status === 204) return false;
    const refused = refusalOf('converted', res, body);
    if (refused) throw refused;
    return Array.isArray(body?.data) && body.data.some((row) => recordId((row as { id?: unknown }).id) === id);
  }

  private async api(step: string, apiDomain: string, accessToken: string, method: string, path: string, payload?: unknown): Promise<{ res: Response; body: Record<string, unknown> | null }> {
    const res = await this.send(step, `${apiDomain}/crm/${API_VERSION}${path}`, {
      method,
      headers: { authorization: `Zoho-oauthtoken ${accessToken}`, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    return { res, body: res.status === 204 ? null : await json(res) };
  }

  private async send(step: string, url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout(ZOHO_TIMEOUT_MS) });
    } catch (error) {
      throw new ZohoUnavailable(step, null, networkWord(error));
    }
  }
}

/** Zoho answered, and the answer was not what the request returns. */
const UNREADABLE = 'unreadable_answer';

/** Codes a later try can change: the request limits, a record another user holds, Zoho's own faults, a token it stopped honouring early. */
const RETRYABLE_CODES = new Set(['TOO_MANY_REQUESTS', 'RECORD_LOCKED', 'ALREADY_MODIFIED', 'INTERNAL_ERROR', 'INVALID_TOKEN', 'INVALID_OAUTHTOKEN', 'AUTHENTICATION_FAILURE']);
const RETRYABLE_STATUSES = new Set([408, 412, 423, 429]);

/** The account's edition has no room for a custom field, or no custom fields at all. */
const cannotAddFields = (code: string | null): boolean => code !== null && /LIMIT_EXCEEDED|LIMIT_REACHED|NOT_SUPPORTED|FEATURE/.test(code);

function first(body: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  const rows = body?.[key];
  const row: unknown = Array.isArray(rows) ? rows[0] : null;
  return row && typeof row === 'object' ? (row as Record<string, unknown>) : null;
}

/**
 * What Zoho refused, or null when it took the request. Zoho reports a refused record inside
 * the answer (`data[0]` or `fields[0]`), under a 2xx or 207 as readily as under a 400, so the
 * record's own `status` is read as well as the HTTP status. Only Zoho's `code`, a machine
 * word, is kept: its `message` and `details` can quote the lead.
 */
function refusalOf(step: string, res: Response, body: Record<string, unknown> | null, recordsKey?: string): Error | null {
  const record = recordsKey ? first(body, recordsKey) : null;
  const refusedRecord = record?.status === 'error' ? record : null;
  if (res.ok && res.status !== 207 && !refusedRecord) return null;
  if (res.ok && !refusedRecord && recordsKey && record?.status === 'success') return null;
  const code = errorWords(refusedRecord?.code ?? body?.code);
  if (res.status >= 500 || RETRYABLE_STATUSES.has(res.status) || (code !== null && RETRYABLE_CODES.has(code))) {
    const seconds = Number(res.headers.get('retry-after'));
    return new ZohoUnavailable(step, res.status, code, Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3_600) * 1000 : null);
  }
  // A record refused under a 2xx is still a refusal: it is recorded as the 400 Zoho gives the same error alone.
  return new ZohoRejected(step, res.status >= 400 ? res.status : 400, code);
}

/** Zoho's "the id given seems to be invalid": the one `INVALID_DATA` that is about the record, not the values. */
function namesTheId(record: Record<string, unknown>): boolean {
  const details = record.details && typeof record.details === 'object' ? (record.details as Record<string, unknown>) : {};
  return details.api_name === 'id' || 'id' in details || (typeof record.message === 'string' && /\bid given\b/i.test(record.message));
}

/** The lead an insert collided with, wherever Zoho's `details` names it. */
function duplicateId(details: unknown): string | null {
  if (!details || typeof details !== 'object') return null;
  const d = details as Record<string, unknown>;
  // Never `details.module.id`: that is the Leads module's id, not a record's.
  const nested = [d.duplicate_record].map((v) => (v && typeof v === 'object' ? (v as { id?: unknown }).id : undefined));
  return [d.id, ...nested].map(recordId).find((id) => id !== null) ?? null;
}

/** A record id as Zoho sends it: a long run of digits, as a string. */
function recordId(value: unknown): string | null {
  return typeof value === 'string' && /^\d{1,30}$/.test(value) ? value : null;
}

/** Why no answer came: our own deadline, or the socket's error code (`ECONNRESET`, `ENOTFOUND`). */
function networkWord(error: unknown): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  const code = error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined;
  return errorWords(code) ?? 'network';
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

async function json(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

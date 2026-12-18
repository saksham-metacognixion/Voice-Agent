import { Injectable } from '@nestjs/common';
import { ZOHO_SCOPES } from '@portal/schemas';
import { errorWords } from './hubspot.gateway';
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
  ) {
    super(`zoho ${step} failed${status === null ? '' : ` with HTTP ${status}`}${detail ? ` (${detail})` : ''}`);
  }
}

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
 * The only code that talks to Zoho (ADR 0055), as `HubSpotGateway` is for HubSpot. Plain
 * HTTPS, no SDK. The client secret and the refresh token go out in a form body and the access
 * token in an Authorization header; no error carries a response body.
 *
 * Every address comes from `zoho-regions.ts`, never from a request.
 */
@Injectable()
export class ZohoGateway {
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

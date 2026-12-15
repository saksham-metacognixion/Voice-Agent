import { createHash, timingSafeEqual } from 'node:crypto';

/*
 * What ties an OAuth redirect to the browser that pressed "Connect" (ADR 0051 §4, reused by
 * ADR 0055). The `state` alone names a workspace, and a link can be forwarded: whoever
 * finished the consent would attach their own account to the sender's workspace. So the
 * connect answer also sets a cookie only that browser holds, Redis keeps its hash beside the
 * state, and the callback refuses a redirect that arrives without it.
 *
 * One cookie per attempt, named after the state, so two tabs connecting at once do not
 * overwrite each other. HttpOnly, host-only, sent only to the callback path. SameSite=Lax
 * is what lets it travel on the top-level navigation back from the provider.
 */

/** From the click on "Connect" to the provider's redirect back. Past it the link is `expired`. */
export const CONNECT_STATE_TTL_S = 600;

/** One provider's cookie: its name prefix and the callback path it is sent to. */
export interface ConnectCookieScope {
  prefix: string;
  path: string;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest();

export function connectCookieName(scope: ConnectCookieScope, state: string): string {
  return `${scope.prefix}_${sha256(state).toString('hex').slice(0, 16)}`;
}

/** What Redis keeps of the browser's key: enough to compare, not enough to replay. */
export function browserKeyHash(key: string): string {
  return sha256(key).toString('base64url');
}

export function browserKeyMatches(key: string | undefined, hash: string): boolean {
  if (!key) return false;
  const given = Buffer.from(browserKeyHash(key));
  const kept = Buffer.from(hash);
  return given.length === kept.length && timingSafeEqual(given, kept);
}

function cookie(scope: ConnectCookieScope, state: string, value: string, maxAge: number, secure: boolean): string {
  return `${connectCookieName(scope, state)}=${value}; Max-Age=${maxAge}; Path=${scope.path}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/** `secure` follows the redirect URI: the cookie has to come back on that origin, and only a dev box has it on http. */
export function setConnectCookie(scope: ConnectCookieScope, state: string, key: string, secure: boolean): string {
  return cookie(scope, state, key, CONNECT_STATE_TTL_S, secure);
}

export function clearConnectCookie(scope: ConnectCookieScope, state: string, secure: boolean): string {
  return cookie(scope, state, '', 0, secure);
}

export function readConnectCookie(scope: ConnectCookieScope, header: string | undefined, state: string): string | undefined {
  if (!header) return undefined;
  const name = connectCookieName(scope, state);
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || undefined;
  }
  return undefined;
}

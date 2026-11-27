import { createHash, timingSafeEqual } from 'node:crypto';
import { GOOGLE_CALLBACK_PATH } from './google.config';

/*
 * What ties Google's redirect to the browser that pressed "Connect" (ADR 0051 §4). The
 * `state` alone names a workspace, and a link can be forwarded: whoever finished the
 * consent would attach their own Google account to the sender's workspace. So the connect
 * answer also sets a cookie only that browser holds, Redis keeps its hash beside the
 * state, and the callback refuses a redirect that arrives without it.
 *
 * One cookie per attempt, named after the state, so two tabs connecting at once do not
 * overwrite each other. HttpOnly, host-only, sent only to the callback path. SameSite=Lax
 * is what lets it travel on the top-level navigation back from Google.
 */

/** From the click on "Connect" to Google's redirect back. Past it the link is `expired`. */
export const CONNECT_STATE_TTL_S = 600;

const sha256 = (value: string) => createHash('sha256').update(value).digest();

export function connectCookieName(state: string): string {
  return `gcal_${sha256(state).toString('hex').slice(0, 16)}`;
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

function cookie(state: string, value: string, maxAge: number, secure: boolean): string {
  return `${connectCookieName(state)}=${value}; Max-Age=${maxAge}; Path=${GOOGLE_CALLBACK_PATH}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/** `secure` follows the redirect URI: the cookie has to come back on that origin, and only a dev box has it on http. */
export function setConnectCookie(state: string, key: string, secure: boolean): string {
  return cookie(state, key, CONNECT_STATE_TTL_S, secure);
}

export function clearConnectCookie(state: string, secure: boolean): string {
  return cookie(state, '', 0, secure);
}

export function readConnectCookie(header: string | undefined, state: string): string | undefined {
  if (!header) return undefined;
  const name = connectCookieName(state);
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || undefined;
  }
  return undefined;
}

import * as shared from '../../common/http/connect-cookie';
import { GOOGLE_CALLBACK_PATH } from './google.config';

/*
 * The Google Calendar connection's cookie (ADR 0051 §4): `gcal_<16 hex of the state's
 * hash>`, sent only to the Google callback. The rules are in `common/http/connect-cookie`.
 */

export { CONNECT_STATE_TTL_S, browserKeyHash, browserKeyMatches } from '../../common/http/connect-cookie';

const SCOPE: shared.ConnectCookieScope = { prefix: 'gcal', path: GOOGLE_CALLBACK_PATH };

export const connectCookieName = (state: string) => shared.connectCookieName(SCOPE, state);
export const setConnectCookie = (state: string, key: string, secure: boolean) => shared.setConnectCookie(SCOPE, state, key, secure);
export const clearConnectCookie = (state: string, secure: boolean) => shared.clearConnectCookie(SCOPE, state, secure);
export const readConnectCookie = (header: string | undefined, state: string) => shared.readConnectCookie(SCOPE, header, state);

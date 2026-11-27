import { isDevEnv } from '../../common/env';

export const GOOGLE_CALLBACK_PATH = '/calendar/google/callback';

/**
 * The Google OAuth client of this environment (ADR 0051). Unset = calendars cannot be
 * connected here and every route says `NOT_CONFIGURED`; nothing is guessed.
 *
 * The redirect URI must match the one registered on the client character for character,
 * so it is its own variable. Only a dev box gets a default (`http://localhost:<API_PORT>`,
 * which Google accepts for a client in testing).
 */
export class GoogleConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim() ?? '';
    this.clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() ?? '';
    const explicit = env.GOOGLE_OAUTH_REDIRECT_URI?.trim() ?? '';
    this.redirectUri = explicit || (isDevEnv(env) ? `http://localhost:${Number(env.API_PORT ?? 4000)}${GOOGLE_CALLBACK_PATH}` : '');
  }

  get missing(): string[] {
    return [
      ...(this.clientId ? [] : ['GOOGLE_OAUTH_CLIENT_ID']),
      ...(this.clientSecret ? [] : ['GOOGLE_OAUTH_CLIENT_SECRET']),
      ...(this.redirectUri ? [] : ['GOOGLE_OAUTH_REDIRECT_URI']),
    ];
  }

  get configured(): boolean {
    return this.missing.length === 0;
  }
}

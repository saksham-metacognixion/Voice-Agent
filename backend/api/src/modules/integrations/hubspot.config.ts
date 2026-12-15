import { isDevEnv } from '../../common/env';

export const HUBSPOT_CALLBACK_PATH = '/integrations/hubspot/callback';

/**
 * The HubSpot app of this environment (ADR 0055; the project in `infra/hubspot/<env>/`).
 * Unset = HubSpot cannot be connected here and the routes say `NOT_CONFIGURED`.
 *
 * The redirect URI must equal one of the app's `redirectUrls` character for character, so
 * it is its own variable. Only a dev box gets a default.
 */
export class HubSpotConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.clientId = env.HUBSPOT_CLIENT_ID?.trim() ?? '';
    this.clientSecret = env.HUBSPOT_CLIENT_SECRET?.trim() ?? '';
    const explicit = env.HUBSPOT_REDIRECT_URI?.trim() ?? '';
    this.redirectUri = explicit || (isDevEnv(env) ? `http://localhost:${Number(env.API_PORT ?? 4000)}${HUBSPOT_CALLBACK_PATH}` : '');
  }

  get missing(): string[] {
    return [
      ...(this.clientId ? [] : ['HUBSPOT_CLIENT_ID']),
      ...(this.clientSecret ? [] : ['HUBSPOT_CLIENT_SECRET']),
      ...(this.redirectUri ? [] : ['HUBSPOT_REDIRECT_URI']),
    ];
  }

  get configured(): boolean {
    return this.missing.length === 0;
  }
}

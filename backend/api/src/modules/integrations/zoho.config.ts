import { isDevEnv } from '../../common/env';
import { ZOHO_REGIONS, type ZohoRegion } from './zoho-regions';

export const ZOHO_CALLBACK_PATH = '/integrations/zoho/callback';

/**
 * The Zoho client of this environment (ADR 0055): a server-based application in Zoho's API
 * console with multi-DC switched on. Unset = Zoho CRM cannot be connected here and the routes
 * say `NOT_CONFIGURED`.
 *
 * The client id is the same in every data centre. The secret is the same too only when the
 * console was told so; otherwise each data centre has its own, given as
 * `ZOHO_CLIENT_SECRET_<REGION>` (`_EU`, `_IN`...), and `ZOHO_CLIENT_SECRET` is the one for
 * every region without its own. The redirect URI must equal the registered one character for
 * character; only a dev box gets a default.
 */
export class ZohoConfig {
  readonly clientId: string;
  readonly redirectUri: string;
  private readonly secret: string;
  private readonly regional: Partial<Record<ZohoRegion, string>>;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.clientId = env.ZOHO_CLIENT_ID?.trim() ?? '';
    this.secret = env.ZOHO_CLIENT_SECRET?.trim() ?? '';
    this.regional = Object.fromEntries(ZOHO_REGIONS.map((region) => [region, env[`ZOHO_CLIENT_SECRET_${region.toUpperCase()}`]?.trim() ?? '']).filter(([, value]) => value));
    const explicit = env.ZOHO_REDIRECT_URI?.trim() ?? '';
    this.redirectUri = explicit || (isDevEnv(env) ? `http://localhost:${Number(env.API_PORT ?? 4000)}${ZOHO_CALLBACK_PATH}` : '');
  }

  /** The secret for a data centre's token server. Never logged, never in a URL. */
  secretFor(region: ZohoRegion): string {
    return this.regional[region] ?? this.secret;
  }

  get missing(): string[] {
    return [
      ...(this.clientId ? [] : ['ZOHO_CLIENT_ID']),
      ...(this.secret ? [] : ['ZOHO_CLIENT_SECRET']),
      ...(this.redirectUri ? [] : ['ZOHO_REDIRECT_URI']),
    ];
  }

  get configured(): boolean {
    return this.missing.length === 0;
  }
}

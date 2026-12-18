/* eslint-disable no-console */
/**
 * ADR 0055 against Zoho itself, on a dev box: the sign-in, the code exchange, the
 * organisation read, a refresh and the revoke, through the same `ZohoGateway` the API uses.
 * It needs no database and no running API.
 *
 *   pnpm --filter @portal/api verify:zoho url
 *       prints the address to open in a browser signed in to Zoho, and the state it carries
 *   pnpm --filter @portal/api verify:zoho finish "<the address Zoho sent the browser to>" <state>
 *       run within a minute of accepting: Zoho's code is short-lived
 *
 * The grant is revoked at the end, unless `--keep`. Refuses to run outside APP_ENV=dev.
 * Prints no code, token or secret.
 */
import { randomBytes } from 'node:crypto';
import { isDevEnv } from '../src/common/env';
import { ZOHO_SCOPES } from '@portal/schemas';
import { ZohoGateway, ZohoGrantRevoked } from '../src/modules/integrations/zoho.gateway';
import { ZohoConfig } from '../src/modules/integrations/zoho.config';
import { regionOfRedirect } from '../src/modules/integrations/zoho-regions';

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  (${detail})` : ''}`);
}

async function main() {
  if (!isDevEnv()) throw new Error('verify:zoho runs on a dev box only (APP_ENV=dev).');
  const config = new ZohoConfig();
  if (!config.configured) throw new Error(`Zoho is not configured here: ${config.missing.join(', ')}`);
  const gateway = new ZohoGateway(config);
  const [mode, redirect, state] = process.argv.slice(2).filter((a) => !a.startsWith('--'));

  if (mode === 'url') {
    const fresh = randomBytes(16).toString('hex');
    console.log(`state: ${fresh}`);
    console.log(gateway.authUrl(fresh));
    return;
  }
  if (mode !== 'finish' || !redirect || !state) throw new Error('usage: verify:zoho url | finish "<redirect address>" <state>');

  const query = new URL(redirect).searchParams;
  console.log('The redirect back');
  check('carries the state we sent', query.get('state') === state);
  check('carries a code', Boolean(query.get('code')), query.get('error') ?? '');
  console.log(`  location: ${query.get('location') ?? '(none)'}  accounts-server: ${query.get('accounts-server') ?? '(none)'}`);
  const region = regionOfRedirect(query.get('location') ?? undefined, query.get('accounts-server') ?? undefined);
  check('names a region and an accounts server of our table', region !== null);
  const code = query.get('code');
  if (!region || !code) return;

  console.log('The code exchange');
  const tokens = await gateway.exchangeCode(region, code);
  check('answers a refresh token', tokens.refreshToken !== null);
  check('names an API domain of the region', tokens.apiDomain !== null, tokens.apiDomain ?? '');
  console.log(`  expires in ${tokens.expiresInS} s; scopes stated: ${tokens.scopes.length ? tokens.scopes.join(' ') : '(none)'}`);
  if (tokens.scopes.length) check('grants every scope we ask for', ZOHO_SCOPES.every((s) => tokens.scopes.some((g) => g.toLowerCase() === s.toLowerCase())));
  if (!tokens.refreshToken || !tokens.apiDomain) return;

  console.log('The organisation');
  const org = await gateway.org(tokens.apiDomain, tokens.accessToken);
  check('is read with the access token', org !== null, org ? `id of ${org.id.length} digits, name ${org.name ? 'given' : 'not given'}` : 'no usable answer: is there a Zoho CRM organisation on this account?');

  console.log('A refresh, sent as a form body');
  const again = await gateway.refresh(region, tokens.refreshToken);
  check('answers an access token', Boolean(again.accessToken));
  check('answers no new refresh token', again.refreshToken === null);
  check('names the same API domain', again.apiDomain === tokens.apiDomain);
  if (org) check('the new token reads the organisation', (await gateway.org(tokens.apiDomain, again.accessToken))?.id === org.id);

  if (process.argv.includes('--keep')) return;
  console.log('The revoke');
  check('is accepted', await gateway.revoke(region, tokens.refreshToken));
  const after = await gateway.refresh(region, tokens.refreshToken).then(
    () => 'still works',
    (error: unknown) => (error instanceof ZohoGrantRevoked ? 'revoked' : error instanceof Error ? error.message : 'unknown'),
  );
  check('a refresh afterwards is refused as a revoked grant', after === 'revoked', after);
}

main()
  .catch((error: unknown) => {
    failures += 1;
    console.error(error instanceof Error ? error.message : error);
  })
  .finally(() => {
    console.log(failures ? `\n${failures} problem(s).` : '\nDone.');
    process.exit(failures ? 1 : 0);
  });

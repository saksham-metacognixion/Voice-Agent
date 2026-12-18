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
 * With `--lead` it also does what a send does, in the account that was signed in: makes our
 * five fields on the Leads module (they stay), creates one lead named "Oraly Verify", finds
 * it again by email and by phone, moves it a stage, creates it a second time to see what a
 * duplicate answers, and asks for a field Zoho does not have. We hold no permission to
 * delete: the lead is left for you to remove, and its id is printed.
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
import { ZOHO_OWN_FIELDS, zohoLookup, zohoNewLeadFields, zohoOwnValues } from '../src/modules/integrations/zoho-lead';

const told = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : 'unknown');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The lead round trip of ADR 0056 §3 and §4, against the account itself. */
async function leadRoundTrip(gateway: ZohoGateway, apiDomain: string, token: string) {
  console.log('Our fields on the Leads module');
  const names = await gateway.ensureLeadFields(apiDomain, token).catch((error: unknown) => told(error));
  if (typeof names === 'string') return check('are made or found', false, names);
  const have = ZOHO_OWN_FIELDS.filter(({ key }) => names[key]).length;
  check('all five are there', have === ZOHO_OWN_FIELDS.length, `${have} of ${ZOHO_OWN_FIELDS.length}: ${Object.values(names).join(', ') || 'none (the edition may allow no custom fields)'}`);

  const stamp = Date.now().toString(36);
  const person = { firstName: null, lastName: 'Oraly Verify', email: `oraly-verify-${stamp}@example.com`, phoneE164: `+1416555${String(Date.now() % 10000).padStart(4, '0')}` };
  const event = { funnelName: 'Verify', stageName: 'New', stageType: 'open' as const, lostReason: null, changedAt: new Date() };

  console.log('A new lead');
  const made = await gateway.createLead(apiDomain, token, { ...zohoNewLeadFields(person), ...zohoOwnValues(names, event), Oraly_No_Such_Field: 'x' }).catch((error: unknown) => told(error));
  if (typeof made === 'string') return check('is created, a field Zoho does not have dropped without a refusal', false, made);
  if (!('id' in made)) return check('is created', false, 'answered as a duplicate');
  check('is created, a field Zoho does not have dropped without a refusal', true, `id ${made.id}: remove it in Zoho afterwards`);

  console.log('Finding it again (Zoho indexes a new record after a while: up to a minute is waited)');
  const lookup = zohoLookup(person)!;
  let byEmail = 0;
  for (let i = 0; i < 12 && byEmail === 0; i += 1) {
    if (i) await sleep(5000);
    byEmail = (await gateway.findLeads(apiDomain, token, lookup)).filter((l) => l.id === made.id).length;
  }
  check('by email', byEmail === 1);
  const byPhone = await gateway.findLeads(apiDomain, token, { ...lookup, email: null });
  check('by phone, from the national digits', byPhone.some((l) => l.id === made.id), `${byPhone.length} result(s) kept`);

  console.log('A stage change');
  const moved = await gateway.updateLead(apiDomain, token, made.id, zohoOwnValues(names, { ...event, stageName: 'Qualified', changedAt: new Date() })).catch((error: unknown) => told(error));
  check('updates the lead', moved === 'updated', String(moved));
  check('a lead that is not converted reads as not converted', !(await gateway.isConverted(apiDomain, token, made.id)));
  const gone = await gateway.updateLead(apiDomain, token, '1'.padEnd(made.id.length, '0'), { Description: 'x' }).catch((error: unknown) => told(error));
  check('an id Zoho does not have answers as gone', gone === 'gone', String(gone));

  console.log('The same person created again');
  const again = await gateway.createLead(apiDomain, token, zohoNewLeadFields(person)).catch((error: unknown) => told(error));
  if (typeof again === 'string') check('answers a lead or names the one that exists', false, again);
  else if ('duplicateOf' in again) check('names the lead that exists', again.duplicateOf === made.id, 'the account holds Email unique');
  else console.log(`  note a second lead was made (id ${again.id}): the account does not hold Email unique. Remove it too.`);
}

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

  if (process.argv.includes('--lead')) await leadRoundTrip(gateway, tokens.apiDomain, again.accessToken);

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

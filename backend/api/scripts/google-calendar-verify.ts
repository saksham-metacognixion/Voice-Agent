/* eslint-disable no-console */
/**
 * ADR 0051 against Google itself, on a dev box, before the portal has a screen for it:
 * connects a Google test account to one local workspace, lists its calendars, optionally
 * chooses one, and shows what the database holds.
 *
 *   pnpm --filter @portal/api verify:google                       # connect (or show) and list calendars
 *   pnpm --filter @portal/api verify:google --select <calendar id>
 *   pnpm --filter @portal/api verify:google --disconnect
 *        [--workspace <tenant id>]   default: the newest workspace owned by a real person (not a test fixture)
 *
 * Needs Postgres, Redis, GOOGLE_OAUTH_CLIENT_ID / _SECRET and SIP_CREDENTIALS_LOCAL_KEY in
 * the repo-root .env, and the redirect URI it prints registered on the Google client. When
 * the API is not running, the script answers Google's redirect itself on the same port and
 * path, through the same `CalendarService.finishConnect` the route calls.
 *
 * Refuses to run outside APP_ENV=dev. Prints no token.
 */
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { adminDb, disconnect } from '@portal/db';
import { createServer } from 'node:http';
import { isDevEnv } from '../src/common/env';
import { CalendarModule, CalendarService, GoogleConfig } from '../src/modules/calendar';
import { CalendarTokenCipher, CryptoModule } from '../src/modules/crypto';
import { RedisModule } from '../src/modules/redis';
import type { WorkspaceContext } from '../src/modules/auth';

@Module({ imports: [RedisModule, CryptoModule, CalendarModule] })
class VerifyModule {}

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!isDevEnv()) throw new Error('verify:google runs on a dev box only (APP_ENV=dev).');
  const app = await NestFactory.createApplicationContext(VerifyModule, { logger: ['warn', 'error'] });
  const calendar = app.get(CalendarService);
  const config = app.get(GoogleConfig);
  try {
    // Test fixtures leave hundreds of workspaces behind on a dev box, all owned by
    // `@example.test` people. The default is the newest workspace a real person owns.
    const tenant = await adminDb.tenant.findFirst({
      where: arg('--workspace')
        ? { id: arg('--workspace') }
        : { memberships: { some: { role: 'owner', user: { NOT: { email: { endsWith: '.test' } } } } } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, memberships: { where: { role: 'owner' }, select: { userId: true, user: { select: { email: true } } }, take: 1 } },
    });
    const owner = tenant?.memberships[0]?.userId;
    if (!tenant || !owner) throw new Error('No workspace with an owner found. Create one in the portal, or pass --workspace <id>.');
    const ctx: WorkspaceContext = { workspaceId: tenant.id, userId: owner, role: 'owner' };
    console.log(`workspace ${tenant.name} (${tenant.id}), owner ${tenant.memberships[0]!.user.email}`);

    if (process.argv.includes('--disconnect')) {
      console.log(await calendar.disconnect(ctx));
      return;
    }

    let overview = await calendar.overview(ctx);
    if (!overview.available) {
      const missing = [...config.missing, ...(app.get(CalendarTokenCipher).configured ? [] : ['SIP_CREDENTIALS_LOCAL_KEY'])];
      throw new Error(`Not configured: ${missing.join(', ')} unset in .env.`);
    }

    if (overview.connection?.status !== 'active') {
      const { url, browserKey } = await calendar.startConnect(ctx);
      const redirect = new URL(config.redirectUri);
      console.log(`\nredirect URI (must be on the Google client): ${config.redirectUri}`);
      const server = createServer((req, res) => {
        const here = new URL(req.url ?? '/', redirect.origin);
        if (here.pathname !== redirect.pathname) return void res.writeHead(404).end();
        const q = here.searchParams;
        void calendar
          // This process started the attempt and holds the key a browser would carry in its cookie.
          .finishConnect({ state: q.get('state') ?? undefined, code: q.get('code') ?? undefined, error: q.get('error') ?? undefined }, null, browserKey)
          .then((outcome) => res.writeHead(200, { 'content-type': 'text/plain' }).end(`Google Calendar: ${outcome}. You can close this tab.`));
      });
      const own = await new Promise<boolean>((resolve) => {
        server.once('error', () => resolve(false));
        server.listen(Number(redirect.port || 80), () => resolve(true));
      });
      // The running API would refuse the redirect: the browser holds no cookie for an attempt started here.
      if (!own) throw new Error(`Port ${redirect.port} is in use, so the running API would answer the redirect and refuse it. Stop the API and rerun, or connect from Settings → Calendar in the portal.`);
      console.log('answering the redirect here');
      console.log(`\nOpen this in a browser and sign in with the Google test account (the link works once, for 10 minutes):\n\n${url}\n`);

      const deadline = Date.now() + 10 * 60_000;
      while (Date.now() < deadline) {
        await sleep(2000);
        overview = await calendar.overview(ctx);
        if (overview.connection?.status === 'active') break;
      }
      server.close();
      if (overview.connection?.status !== 'active') throw new Error('No connection after 10 minutes. Was the consent finished, with all three permissions ticked?');
    }
    console.log(`connected as ${overview.connection.account_email} (by ${overview.connection.connected_by}, ${overview.connection.connected_at})`);

    if (arg('--select')) overview = await calendar.selectCalendar(ctx, { calendar_id: arg('--select')! });
    const { items } = await calendar.listCalendars(ctx);
    console.log('\ncalendars this account owns:');
    for (const c of items) console.log(`  ${c.selected ? '●' : '○'} ${c.name}${c.primary ? ' (primary)' : ''}  ${c.timezone ?? 'no time zone'}  id=${c.id}`);
    if (!items.some((c) => c.selected)) console.log('\nnone chosen yet: rerun with --select <id>');

    const row = await adminDb.calendarConnection.findUniqueOrThrow({ where: { tenantId: tenant.id } });
    const stored = row.refreshTokenJson as Record<string, unknown>;
    console.log(`\nstored: status=${row.status} scopes=${row.scopes.length} token=envelope(${Object.keys(stored).sort().join(',')}) wrapped by ${String(stored.kid).split(':')[0]}`);
  } finally {
    await app.close();
    await disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

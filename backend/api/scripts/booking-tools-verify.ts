/* eslint-disable no-console */
/**
 * ADR 0050 against the voice platform and Google themselves, on a dev box: an agent built
 * the way a publish builds it (`bookingTools()`, `bookingBlock()`) asks the running API for
 * free times and books one, through the real `/webhooks/retell/tools/*` routes.
 *
 *   pnpm --filter @portal/api verify:booking-tools [--workspace <tenant id>] [--voice] [--keep]
 *
 * By default it is a text chat, which runs the same response engine as a call and costs a
 * fraction of one. `--voice` places one web call instead, joined by headless Chrome with a
 * muted microphone and capped at 60 s.
 *
 * Needs the API running, `API_PUBLIC_URL` reaching it (a tunnel), and a workspace with a
 * calendar chosen and booking settings saved. No email is given, so nobody is invited.
 * The events, rows and platform objects it creates are removed, unless `--keep`.
 *
 * Refuses to run outside APP_ENV=dev. Prints no token.
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { adminDb, disconnect } from '@portal/db';
import { localClock, wallTime } from '@portal/schemas';
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppModule } from '../src/app.module';
import { isDevEnv } from '../src/common/env';
import { AvailabilityService, eventIdFor } from '../src/modules/booking';
import { CalendarService, GoogleCalendarGateway } from '../src/modules/calendar';
import { bookingBlock } from '../src/modules/prompting/booking-rules';
import { runtimePrompt } from '../src/modules/prompting/documents';
import { RetellGateway } from '../src/modules/retell';

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const has = (flag: string) => process.argv.includes(flag);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DAY_MS = 86_400_000;

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  (${detail})` : ''}`);
}

const SCRIPT = `You are the receptionist for {{business_name}}. Greet the caller, help them with an appointment, and keep every reply under 30 words.`;

interface Message {
  role: string;
  content?: string;
  name?: string;
  arguments?: string;
  tool_call_id?: string;
}

async function main() {
  if (!isDevEnv()) throw new Error('verify:booking-tools runs on a dev box only (APP_ENV=dev).');
  const publicUrl = (process.env.API_PUBLIC_URL ?? '').replace(/\/+$/, '');
  const health = await fetch(`${publicUrl}/health`, { headers: { 'ngrok-skip-browser-warning': '1' } }).catch(() => null);
  if (health?.status !== 200) throw new Error(`API_PUBLIC_URL does not reach the API (${health?.status ?? 'no answer'}). Start the tunnel first; nothing was spent.`);

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['warn', 'error'] });
  const gw = app.get(RetellGateway);
  const availability = app.get(AvailabilityService);
  const calendar = app.get(CalendarService);
  const google = app.get(GoogleCalendarGateway);
  const cleanup: (() => Promise<unknown>)[] = [];
  let workspaceId: string | null = null;
  const callIds: string[] = [];

  const deleteEvent = (eventId: string) =>
    calendar.withCalendar(workspaceId!, async (access) => {
      const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(access.calendarId)}/events/${eventId}?sendUpdates=none`, { method: 'DELETE', headers: { authorization: `Bearer ${access.accessToken}` } });
      return res.status;
    });

  try {
    const tenant = await adminDb.tenant.findFirst({
      where: arg('--workspace')
        ? { id: arg('--workspace') }
        : { calendarConnection: { status: 'active', calendarId: { not: null } }, memberships: { some: { role: 'owner', user: { NOT: { email: { endsWith: '.test' } } } } } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, timezone: true },
    });
    if (!tenant) throw new Error('No workspace with a connected calendar and a chosen calendar. Pass --workspace <id>.');
    workspaceId = tenant.id;

    const now = new Date();
    const free = await availability.freeTimes(tenant.id, new Date(now.getTime() + DAY_MS), new Date(now.getTime() + 8 * DAY_MS), now);
    const slot = free.slots[0];
    if (!slot) throw new Error('No free time in the next week. Widen the booking hours or clear the calendar.');
    const clock = localClock(new Date(slot.start), free.timezone)!;
    const time = wallTime(clock.minutes);
    const longDate = new Intl.DateTimeFormat('en-CA', { timeZone: free.timezone, dateStyle: 'full' }).format(new Date(slot.start));
    const spoken = new Intl.DateTimeFormat('en-US', { timeZone: free.timezone, hour: 'numeric', minute: '2-digit' }).format(new Date(slot.start));
    const sameDay = free.slots.filter((s) => localClock(new Date(s.start), free.timezone)?.date === clock.date).map((s) => wallTime(localClock(new Date(s.start), free.timezone)!.minutes));
    console.log(`workspace ${tenant.name} (${tenant.id}), ${free.timezone}; target ${clock.date} ${time}, ${sameDay.length} free times that day`);

    const stack = await adminDb.agentStackConfig.findFirst({ orderBy: { version: 'desc' }, select: { tiersJson: true } });
    const standard = (stack?.tiersJson as { standard?: { model?: string; default_voice_id?: string } } | null)?.standard;
    if (!standard?.model || !standard.default_voice_id) throw new Error('No Standard stack in agent_stack_configs (pnpm db:seed).');

    const variables = {
      business_name: tenant.name,
      agent_name: 'Sophie',
      caller_number: '',
      primary_language: 'en-US',
      current_time: new Intl.DateTimeFormat('en-GB', { timeZone: tenant.timezone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(now),
      business_open: 'true',
      next_open_time: '',
    };
    const voice = has('--voice');
    const name = voice ? 'Oraly Linetest' : 'Oraly Tooltest';
    // A muted joiner says nothing, so the voice run books on the agent's own first turn.
    const lineTest = `\nThis is a line test. Immediately after your greeting, without waiting for the caller: call check_availability for ${clock.date}, say two of the times, then call book_appointment for ${clock.date} at ${time} for ${name} with no email address, say the result, and end the call.`;
    const llm = await gw.createLlm({
      prompt: runtimePrompt(voice ? SCRIPT + lineTest : SCRIPT, { documents: [] }, null, null, bookingBlock()),
      beginMessage: `Thanks for calling ${tenant.name}. How can I help?`,
      model: standard.model as never,
      defaultDynamicVariables: variables,
      booking: true,
    });
    cleanup.push(() => gw.client.llm.delete(llm.llm_id));
    console.log(`llm ${llm.llm_id} (${standard.model})`);

    const seen: Message[] = [];
    let said = '';
    let cost: unknown = null;
    let callId: string;

    if (!voice) {
      const agent = await gw.client.chatAgent.create({ agent_name: 'dev-booking-tools-chat', response_engine: { type: 'retell-llm', llm_id: llm.llm_id } });
      cleanup.unshift(() => gw.client.chatAgent.delete(agent.agent_id));
      const chat = await gw.client.chat.create({ agent_id: agent.agent_id, metadata: { tenant_id: tenant.id, test: true }, retell_llm_dynamic_variables: variables });
      callId = chat.chat_id;
      callIds.push(callId);
      const turns = [
        `Hi, I would like to book an appointment on ${longDate}.`,
        `${spoken} works for me. My name is ${name}. I do not have an email address, so please book it without one.`,
        'Yes, that is right. Please book it.',
      ];
      const booked = () => seen.some((m) => m.role === 'tool_call_invocation' && m.name === 'book_appointment');
      for (let i = 0; i < turns.length + 1; i++) {
        // One more "yes" only when the agent asked again instead of booking.
        const user = turns[i] ?? (booked() ? null : 'Yes, please go ahead and book it.');
        if (!user) break;
        console.log(`\n  user: ${user}`);
        const res = await gw.client.chat.createChatCompletion({ chat_id: chat.chat_id, content: user }, { timeout: 60_000, maxRetries: 0 });
        for (const m of res.messages as Message[]) {
          seen.push(m);
          if (m.role === 'agent') console.log(`  agent: ${m.content}`);
          else if (m.role === 'tool_call_invocation') console.log(`  tool→ ${m.name}(${m.arguments})`);
          else if (m.role === 'tool_call_result') console.log(`  tool← ${String(m.content).slice(0, 400)}`);
        }
      }
      const final = (await gw.client.chat.retrieve(chat.chat_id)) as unknown as { chat_cost?: unknown };
      cost = final.chat_cost ?? null;
      await gw.client.chat.end(chat.chat_id).catch(() => undefined);
      said = seen.filter((m) => m.role === 'agent').map((m) => m.content ?? '').join(' ');
    } else {
      const agent = await gw.client.agent.create({
        agent_name: 'dev-booking-tools-voice',
        response_engine: { type: 'retell-llm', llm_id: llm.llm_id },
        voice_id: standard.default_voice_id,
        language: 'en-US',
        // The cap on what this run can cost.
        max_call_duration_ms: 60_000,
        reminder_trigger_ms: 4000,
        reminder_max_count: 3,
      });
      cleanup.unshift(() => gw.client.agent.delete(agent.agent_id));
      const call = await gw.client.call.createWebCall({ agent_id: agent.agent_id, metadata: { tenant_id: tenant.id, test: true }, retell_llm_dynamic_variables: variables });
      callId = call.call_id;
      callIds.push(callId);
      const out = path.resolve(arg('--out') ?? path.resolve(__dirname, '../../.verify-booking-tools'));
      await mkdir(out, { recursive: true });
      // The join credential for this one call: handed to the browser, removed afterwards.
      const tokenFile = path.join(out, 'voice-token.json');
      await writeFile(tokenFile, JSON.stringify(call));
      cleanup.unshift(() => rm(out, { recursive: true, force: true }));
      console.log(`web call ${call.call_id}; joining from headless Chrome`);
      const joiner = spawn(process.execPath, [path.resolve(__dirname, '../../scripts/tool-call-spike-join.mjs'), out], { stdio: 'inherit', env: { ...process.env, CHROME_PATH: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' } });
      let final: { call_status?: string; transcript?: string; call_cost?: unknown; disconnection_reason?: string; duration_ms?: number } = {};
      for (const deadline = Date.now() + 120_000; Date.now() < deadline; ) {
        await sleep(4000);
        final = (await gw.client.call.retrieve(call.call_id)) as never;
        if (final.call_status === 'ended' || final.call_status === 'error' || final.call_status === 'not_connected') break;
      }
      joiner.kill();
      await sleep(3000);
      final = (await gw.client.call.retrieve(call.call_id)) as never;
      console.log(`\ncall ${final.call_status} (${final.disconnection_reason ?? '-'}), ${Math.round((final.duration_ms ?? 0) / 1000)} s\n${final.transcript ?? ''}`);
      cost = final.call_cost ?? null;
      said = (final.transcript ?? '')
        .split('\n')
        .filter((line) => /^agent:/i.test(line))
        .join(' ');
    }

    console.log('');
    if (!voice) {
      const asked = seen.find((m) => m.role === 'tool_call_invocation' && m.name === 'check_availability');
      check('the agent asked for the free times of the date', !!asked && (asked.arguments ?? '').includes(clock.date), asked?.arguments ?? 'no call');
      const answer = seen.find((m) => m.role === 'tool_call_result' && m.tool_call_id === asked?.tool_call_id);
      check('our route answered with that day’s free times', sameDay.every((t) => (answer?.content ?? '').includes(t)) && sameDay.length > 0, `${sameDay.length} times`);
      const booking = seen.find((m) => m.role === 'tool_call_invocation' && m.name === 'book_appointment');
      check('the agent booked the agreed time', !!booking && (booking.arguments ?? '').includes(clock.date) && (booking.arguments ?? '').includes(time), booking?.arguments ?? 'no call');
      const result = seen.find((m) => m.role === 'tool_call_result' && m.tool_call_id === booking?.tool_call_id);
      check('our route answered confirmed', (result?.content ?? '').includes('"confirmed"'), String(result?.content ?? '').slice(0, 120));
    }
    const rows = await adminDb.booking.findMany({ where: { tenantId: tenant.id, callId }, orderBy: { createdAt: 'asc' } });
    const row = rows.find((r) => r.status === 'confirmed');
    check('one confirmed booking is on record for the call', rows.filter((r) => r.status === 'confirmed').length === 1, rows.map((r) => r.status).join(', ') || 'no rows');
    check('at the agreed time, for the caller', row?.startsAt.getTime() === slot.start && row?.callerName === name, `${row?.startsAt.toISOString()} ${row?.callerName}`);
    const event = row ? await calendar.withCalendar(tenant.id, (a) => google.eventExists(a.accessToken, a.calendarId, eventIdFor(row.id))) : null;
    check('the event is in the calendar at that time', event?.start?.getTime() === slot.start);
    check('the agent said it is confirmed', /\bconfirmed\b|\bbooked\b/i.test(said));
    console.log(`\n  platform cost: ${JSON.stringify(cost)}`);
  } finally {
    if (!has('--keep')) {
      console.log('\ncleaning up');
      if (workspaceId && callIds.length) {
        const rows = await adminDb.booking.findMany({ where: { tenantId: workspaceId, callId: { in: callIds } }, select: { id: true } });
        for (const { id } of rows) {
          const status = await deleteEvent(eventIdFor(id)).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
          console.log(`  event ${eventIdFor(id)}: ${status === 204 ? 'deleted' : status === 404 || status === 410 ? 'was never created' : status}`);
        }
        const { count } = await adminDb.booking.deleteMany({ where: { tenantId: workspaceId, callId: { in: callIds } } });
        console.log(`  ${count} booking rows removed`);
      }
      for (const step of cleanup) await step().catch((e: unknown) => console.warn(`  cleanup: ${e instanceof Error ? e.message : String(e)}`));
    }
    await app.close();
    await disconnect();
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

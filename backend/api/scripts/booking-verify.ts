/* eslint-disable no-console */
/**
 * ADR 0052 against Google itself, on a dev box: one real booking in the connected calendar,
 * through the same `BookingService.book()` the agent's tool route will call.
 *
 *   pnpm --filter @portal/api verify:booking [--workspace <tenant id>] [--keep]
 *
 * It books the first free time at least a day ahead, then checks, in order: the event is in
 * the calendar at that time; a repeat of the same tool call returns the same booking; the
 * time is no longer offered; another caller is refused it; a second insert under the same
 * id creates nothing; and once the event is deleted in the calendar the time is free and
 * bookable again, with the first row marked cancelled.
 *
 * The events it creates are deleted and its `bookings` rows removed, unless `--keep`.
 * Nobody is invited: no email is given. Needs the workspace connected with a calendar
 * chosen (`verify:google`, or Settings → Calendar) and its booking settings saved.
 *
 * Refuses to run outside APP_ENV=dev. Prints no token.
 */
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { adminDb, disconnect } from '@portal/db';
import { randomUUID } from 'node:crypto';
import { isDevEnv } from '../src/common/env';
import { AlertsModule } from '../src/modules/alerts';
import { AvailabilityService, BookingModule, BookingService, eventIdFor } from '../src/modules/booking';
import { CalendarService, GoogleCalendarGateway } from '../src/modules/calendar';
import { CryptoModule } from '../src/modules/crypto';
import { RedisModule } from '../src/modules/redis';

@Module({ imports: [RedisModule, CryptoModule, AlertsModule, BookingModule] })
class VerifyModule {}

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const DAY_MS = 86_400_000;

let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  (${detail})` : ''}`);
}

async function main() {
  if (!isDevEnv()) throw new Error('verify:booking runs on a dev box only (APP_ENV=dev).');
  const app = await NestFactory.createApplicationContext(VerifyModule, { logger: ['warn', 'error'] });
  const booking = app.get(BookingService);
  const availability = app.get(AvailabilityService);
  const calendar = app.get(CalendarService);
  const google = app.get(GoogleCalendarGateway);
  const run = `verify-${randomUUID().slice(0, 8)}`;
  let workspaceId: string | null = null;
  const created: string[] = [];

  /** Deletes an event at Google. The gateway has no delete: the product never removes an event. */
  const deleteEvent = (eventId: string) =>
    calendar.withCalendar(workspaceId!, async (access) => {
      const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(access.calendarId)}/events/${eventId}?sendUpdates=none`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${access.accessToken}` },
      });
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
    if (!tenant) throw new Error('No workspace with a connected calendar and a chosen calendar. Connect one in Settings → Calendar, or pass --workspace <id>.');
    workspaceId = tenant.id;
    console.log(`workspace ${tenant.name} (${tenant.id}), ${tenant.timezone}, run ${run}`);

    const now = new Date();
    const from = new Date(now.getTime() + DAY_MS);
    const to = new Date(now.getTime() + 8 * DAY_MS);
    const before = await availability.freeTimes(tenant.id, from, to, now);
    const slot = before.slots[0];
    if (!slot) throw new Error('No free time in the next week. Widen the booking hours or clear the calendar.');
    const start = new Date(slot.start);
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: before.timezone, dateStyle: 'full', timeStyle: 'short' }).format(start);
    console.log(`\n${before.slots.length} free times in the next week; booking ${local} (${start.toISOString()}), ${before.settings.appointment_minutes} min\n`);

    const details = { start: start.toISOString(), name: 'Oraly booking check', phone: '+14165550100', notes: `Made by verify:booking (${run}). Safe to delete.` };
    const first = await booking.book({ workspaceId: tenant.id, details, toolCallId: `${run}-a`, callId: `${run}-call-1`, source: 'test' });
    check('the booking is confirmed', first.status === 'confirmed', JSON.stringify(first));
    if (first.status !== 'confirmed') throw new Error('The first booking was not confirmed; nothing else can be checked.');
    created.push(first.bookingId);

    const event = await calendar.withCalendar(tenant.id, (a) => google.eventExists(a.accessToken, a.calendarId, eventIdFor(first.bookingId)));
    check('the event is in the calendar under the booking’s id', event !== null);
    check('at the booked time', event?.start?.getTime() === slot.start && event?.end?.getTime() === slot.end, `${event?.start?.toISOString()} to ${event?.end?.toISOString()}`);
    console.log(`       ${event?.link ?? 'no link'}`);
    const row = await adminDb.booking.findUniqueOrThrow({ where: { id: first.bookingId } });
    check('the row is confirmed and holds the event’s link', row.status === 'confirmed' && !!row.eventLink, `${row.status}`);

    const retry = await booking.book({ workspaceId: tenant.id, details, toolCallId: `${run}-a`, callId: `${run}-call-1`, source: 'test' });
    check('the same tool call again returns the same booking', retry.status === 'confirmed' && retry.bookingId === first.bookingId && retry.repeated);
    const again = await booking.book({ workspaceId: tenant.id, details, toolCallId: `${run}-b`, callId: `${run}-call-1`, source: 'test' });
    check('the same call asking again for its time returns the same booking', again.status === 'confirmed' && again.bookingId === first.bookingId && again.repeated);

    const after = await availability.freeTimes(tenant.id, from, to, now);
    check('Google’s free/busy now reports the time taken', !after.slots.some((s) => s.start === slot.start), `${before.slots.length} → ${after.slots.length} free times`);

    const other = await booking.book({ workspaceId: tenant.id, details: { ...details, name: 'Second caller' }, toolCallId: `${run}-c`, callId: `${run}-call-2`, source: 'test' });
    check('another caller is refused the time', other.status === 'not_confirmed' && other.reason === 'slot_taken', JSON.stringify(other));
    if (other.bookingId) created.push(other.bookingId);

    const second = await calendar.withCalendar(tenant.id, (a) =>
      google.insertEvent(a.accessToken, a.calendarId, { id: eventIdFor(first.bookingId), summary: 'Should not appear', description: '', start, end: new Date(slot.end), timeZone: before.timezone }),
    );
    check('a second insert under the same id is answered as already created', second.link === null);
    const still = await calendar.withCalendar(tenant.id, (a) => google.eventExists(a.accessToken, a.calendarId, eventIdFor(first.bookingId)));
    check('and the event is unchanged', still?.link === event?.link && still?.start?.getTime() === slot.start);

    const deleted = await deleteEvent(eventIdFor(first.bookingId));
    check('the event is deleted in the calendar (as the business would)', deleted === 204, `HTTP ${deleted}`);
    const gone = await calendar.withCalendar(tenant.id, (a) => google.eventExists(a.accessToken, a.calendarId, eventIdFor(first.bookingId)));
    check('a deleted event reads as no event', gone === null);
    const freed = await availability.freeTimes(tenant.id, from, to, now);
    check('the time is offered again', freed.slots.some((s) => s.start === slot.start));

    const rebook = await booking.book({ workspaceId: tenant.id, details: { ...details, name: 'Third caller' }, toolCallId: `${run}-d`, callId: `${run}-call-3`, source: 'test' });
    check('and a new caller can book it', rebook.status === 'confirmed' && rebook.bookingId !== first.bookingId, JSON.stringify(rebook));
    if (rebook.bookingId) created.push(rebook.bookingId);
    const old = await adminDb.booking.findUniqueOrThrow({ where: { id: first.bookingId } });
    check('the first row is now cancelled', old.status === 'cancelled', old.status);
  } finally {
    if (workspaceId && created.length && !process.argv.includes('--keep')) {
      console.log('\ncleaning up');
      for (const id of created) {
        const status = await deleteEvent(eventIdFor(id)).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
        console.log(`  event ${eventIdFor(id)}: ${status === 204 ? 'deleted' : status === 404 || status === 410 ? 'already gone' : status}`);
      }
      const { count } = await adminDb.booking.deleteMany({ where: { tenantId: workspaceId, toolCallId: { startsWith: run } } });
      console.log(`  ${count} booking rows removed`);
    }
    await app.close();
    await disconnect();
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  if (failures) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

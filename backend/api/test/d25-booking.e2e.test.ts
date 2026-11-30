import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type BookingSettings, localClock, shiftDate, zonedInstant } from '@portal/schemas';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OpsAlertService } from '../src/modules/alerts';
import { type BookInput, BookingService, eventIdFor } from '../src/modules/booking';
import { GoogleCalendarGateway } from '../src/modules/calendar';
import { RedisCache, redisKeys } from '../src/modules/redis';
import { type D5Harness, type TestWorkspace, addMember, createWorkspace, startD5Harness } from './d5-fixtures';
import { authFor, caller } from './d6-fixtures';
import { type FakeAccount, FakeGoogle, account } from './google-fixtures';

/*
 * ADR 0052 end to end: booking settings, free times, and the booking itself with its
 * double-booking protection. Google is substituted at the HTTP boundary (`FakeGoogle`),
 * so the real gateway, the real lock in Redis and the real constraint in Postgres run.
 *
 * Needs Postgres, Redis and the seed (pnpm infra:up && pnpm db:deploy && pnpm db:seed).
 */

process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client.apps.googleusercontent.com';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';
process.env.GOOGLE_OAUTH_REDIRECT_URI = 'https://api.test/calendar/google/callback';
process.env.PORTAL_URL = 'https://app.test';

const TORONTO = 'America/Toronto';
const BOOKINGS = 'bookings@group.calendar.google.com';

let h: D5Harness;
let app: NestFastifyApplication;
let google: FakeGoogle;
let auth: ReturnType<typeof authFor>;
let call: ReturnType<typeof caller>;
let bookings: BookingService;

beforeAll(async () => {
  h = await startD5Harness({ workers: false });
  app = h.app;
  auth = authFor(h.customerTenant);
  call = caller(app);
  bookings = app.get(BookingService);
});

beforeEach(() => {
  google = new FakeGoogle();
  (app.get(GoogleCalendarGateway) as unknown as { fetch: FakeGoogle['fetch'] }).fetch = google.fetch;
});

afterAll(async () => {
  await h?.stop();
  await adminDb.$disconnect();
});

/** The first Monday at least two days away, as a date in Toronto. Every test books into that week. */
const MONDAY = (() => {
  let day = shiftDate(localClock(new Date(), TORONTO)!.date, 2);
  while (day.weekday !== 'mon') day = shiftDate(day.date, 1);
  return day.date;
})();
const TUESDAY = shiftDate(MONDAY, 1).date;
/** An instant from a Toronto wall-clock time on a date. */
const at = (date: string, hhmm: string) => new Date(zonedInstant(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)), TORONTO)!);
const iso = (date: string, hhmm: string) => at(date, hhmm).toISOString();

const SETTINGS: BookingSettings = {
  appointment_minutes: 30,
  buffer_before_minutes: 0,
  buffer_after_minutes: 0,
  min_notice_minutes: 0,
  max_days_ahead: 30,
  hours: { days: { mon: [{ open: '09:00', close: '12:00' }], tue: [{ open: '09:00', close: '10:00' }] }, closed_dates: [] },
};

async function connect(ws: TestWorkspace, who: FakeAccount, calendarId: string | null = BOOKINGS): Promise<void> {
  const start = await app.inject({ method: 'POST', url: '/calendar/google/connect', headers: await auth(ws.sub, ws.workspaceId) });
  const state = new URL((start.json() as { url: string }).url).searchParams.get('state')!;
  const cookie = String(start.headers['set-cookie'] ?? '').split(';')[0]!;
  const back = await app.inject({ method: 'GET', url: `/calendar/google/callback?${new URLSearchParams({ state, code: google.codeFor(who) })}`, headers: { cookie } });
  expect(String(back.headers.location)).toContain('google=connected');
  if (calendarId) expect((await call('PUT', '/calendar/google/calendar', await auth(ws.sub, ws.workspaceId), { calendar_id: calendarId })).status).toBe(200);
}

/** A workspace that can be booked: settings saved, account connected, the Bookings calendar chosen. */
async function bookable(label: string, settings: BookingSettings = SETTINGS, calendarId = BOOKINGS): Promise<{ ws: TestWorkspace; who: FakeAccount }> {
  const ws = await createWorkspace(label);
  const who = account(`${label}@example.test`);
  // A calendar id is one calendar at Google, whoever asks: a second business has its own.
  if (calendarId !== BOOKINGS) who.calendars.push({ id: calendarId, summary: 'Appointments', accessRole: 'owner', timeZone: TORONTO });
  expect((await call('PUT', '/booking/settings', await auth(ws.sub, ws.workspaceId), settings)).status).toBe(200);
  await connect(ws, who, calendarId);
  return { ws, who };
}

const request = (ws: TestWorkspace, start: Date, over: Partial<BookInput> & { name?: string; email?: string; phone?: string; notes?: string } = {}): BookInput => ({
  workspaceId: ws.workspaceId,
  toolCallId: over.toolCallId ?? `tool-${randomUUID()}`,
  callId: over.callId ?? `call-${randomUUID()}`,
  details: { start: start.toISOString(), name: over.name ?? 'Dana Lee', ...(over.email ? { email: over.email } : {}), ...(over.phone ? { phone: over.phone } : {}), ...(over.notes ? { notes: over.notes } : {}) },
});

/** Makes the workspace's open attempts old enough that their event can no longer be on its way. */
const ageOpenAttempts = (ws: TestWorkspace) => adminDb.booking.updateMany({ where: { tenantId: ws.workspaceId, status: 'pending' }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } });
const rows = (ws: TestWorkspace) => adminDb.booking.findMany({ where: { tenantId: ws.workspaceId }, orderBy: { createdAt: 'asc' } });
const freeOn = async (ws: TestWorkspace, date: string, days = 1) => {
  const res = await call('GET', `/booking/availability?from=${date}&days=${days}`, await auth(ws.sub, ws.workspaceId));
  return res as { status: number; body: { code?: string; timezone: string; appointment_minutes: number; days: { date: string; slots: { start: string; end: string }[] }[] } };
};

describe('booking settings', () => {
  it('answers a proposal until the workspace saves its own', async () => {
    const ws = await createWorkspace('bk-proposal');
    const res = await call('GET', '/booking/settings', await auth(ws.sub, ws.workspaceId));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ saved: false, timezone: TORONTO, updated_at: null, settings: { appointment_minutes: 30, buffer_before_minutes: 0, buffer_after_minutes: 0, min_notice_minutes: 60, max_days_ahead: 30 } });
    expect(Object.keys((res.body.settings as BookingSettings).hours.days)).toEqual(['mon', 'tue', 'wed', 'thu', 'fri']);
    expect(await adminDb.bookingSetting.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });

  it('proposes the business hours when the workspace has set them', async () => {
    const ws = await createWorkspace('bk-hours');
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { businessHoursJson: { days: { sat: [{ open: '10:00', close: '14:00' }] }, closed_dates: [] } } });
    const res = await call('GET', '/booking/settings', await auth(ws.sub, ws.workspaceId));
    expect((res.body.settings as BookingSettings).hours.days).toEqual({ sat: [{ open: '10:00', close: '14:00' }] });
  });

  it('saves the whole set per workspace, replaces it on the next save, and audits both', async () => {
    const ws = await createWorkspace('bk-save');
    const headers = await auth(ws.sub, ws.workspaceId);
    const first = await call('PUT', '/booking/settings', headers, { ...SETTINGS, buffer_after_minutes: 10 });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ saved: true, timezone: TORONTO, settings: { ...SETTINGS, buffer_after_minutes: 10 } });
    expect(first.body.updated_at).toEqual(expect.any(String));

    const second = await call('PUT', '/booking/settings', headers, { ...SETTINGS, appointment_minutes: 45, hours: { days: { fri: [{ open: '13:00', close: '17:00' }] }, closed_dates: ['2027-01-01'] } });
    expect(second.body.settings).toEqual({ ...SETTINGS, appointment_minutes: 45, hours: { days: { fri: [{ open: '13:00', close: '17:00' }] }, closed_dates: ['2027-01-01'] } });
    expect((await call('GET', '/booking/settings', headers)).body.settings).toEqual(second.body.settings);
    expect(await adminDb.bookingSetting.count({ where: { tenantId: ws.workspaceId } })).toBe(1);

    const audit = await adminDb.auditLog.findMany({ where: { tenantId: ws.workspaceId, action: { startsWith: 'booking.' } }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['booking.settings_saved', 'booking.settings_updated']);
    expect(audit[1]).toMatchObject({ actorUserId: ws.userId, targetType: 'booking_settings' });
    expect(audit[1]!.metaJson).toMatchObject({ appointment_minutes: 45, days_open: ['fri'] });
  });

  it('refuses settings nothing could be booked from, naming the field', async () => {
    const ws = await createWorkspace('bk-invalid');
    const headers = await auth(ws.sub, ws.workspaceId);
    const fieldsOf = async (body: unknown) => {
      const res = await call('PUT', '/booking/settings', headers, body);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('VALIDATION_FAILED');
      return (res.body.fields as { field: string }[]).map((f) => f.field);
    };
    expect(await fieldsOf({ ...SETTINGS, appointment_minutes: 33 })).toContain('appointment_minutes');
    expect(await fieldsOf({ ...SETTINGS, buffer_before_minutes: 500 })).toContain('buffer_before_minutes');
    expect(await fieldsOf({ ...SETTINGS, hours: { days: {}, closed_dates: [] } })).toContain('hours.days');
    expect(await fieldsOf({ ...SETTINGS, appointment_minutes: 120, hours: { days: { mon: [{ open: '09:00', close: '10:00' }] }, closed_dates: [] } })).toContain('hours.days.mon');
    expect(await fieldsOf({})).toContain('appointment_minutes');
    expect(await adminDb.bookingSetting.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });

  it('refuses to save hours for a workspace whose time zone cannot be read', async () => {
    const ws = await createWorkspace('bk-zone');
    await adminDb.tenant.update({ where: { id: ws.workspaceId }, data: { timezone: 'Mars/Olympus' } });
    const res = await call('PUT', '/booking/settings', await auth(ws.sub, ws.workspaceId), SETTINGS);
    expect(res).toMatchObject({ status: 409, body: { code: 'WORKSPACE_TIMEZONE_INVALID' } });
    expect(await adminDb.bookingSetting.count({ where: { tenantId: ws.workspaceId } })).toBe(0);
  });

  it('lets any member read and only an owner or admin save, and keeps workspaces apart', async () => {
    const ws = await createWorkspace('bk-roles');
    const admin = await addMember(ws.workspaceId, 'bk-admin', 'admin');
    const editor = await addMember(ws.workspaceId, 'bk-editor', 'editor');
    const viewer = await addMember(ws.workspaceId, 'bk-viewer', 'viewer');
    expect((await call('PUT', '/booking/settings', await auth(editor.sub, ws.workspaceId), SETTINGS)).status).toBe(403);
    expect((await call('PUT', '/booking/settings', await auth(viewer.sub, ws.workspaceId), SETTINGS)).status).toBe(403);
    expect((await call('PUT', '/booking/settings', await auth(admin.sub, ws.workspaceId), SETTINGS)).status).toBe(200);
    expect((await call('GET', '/booking/settings', await auth(viewer.sub, ws.workspaceId))).body.saved).toBe(true);
    expect((await call('GET', '/booking/settings', {})).status).toBe(401);

    const other = await createWorkspace('bk-other');
    expect((await call('GET', '/booking/settings', await auth(other.sub, other.workspaceId))).body.saved).toBe(false);
    // A member of one workspace cannot reach another's settings by naming it.
    expect((await call('GET', '/booking/settings', await auth(other.sub, ws.workspaceId))).status).toBe(403);
  });
});

describe('free times', () => {
  it('says what is missing before it asks the calendar anything', async () => {
    const ws = await createWorkspace('fr-missing');
    const headers = await auth(ws.sub, ws.workspaceId);
    expect((await freeOn(ws, MONDAY)).body.code).toBe('BOOKING_NOT_CONFIGURED');
    await call('PUT', '/booking/settings', headers, SETTINGS);
    expect(await freeOn(ws, MONDAY)).toMatchObject({ status: 409, body: { code: 'CALENDAR_NOT_CONNECTED' } });
    await connect(ws, account('fr-missing@example.test'), null);
    expect(await freeOn(ws, MONDAY)).toMatchObject({ status: 409, body: { code: 'CALENDAR_NOT_SELECTED' } });
    expect(google.requests.some((r) => r.url.includes('freeBusy'))).toBe(false);
  });

  it('is the booking hours cut into appointments, minus what the calendar reports busy', async () => {
    const { ws } = await bookable('fr-busy');
    // By hand in the chosen calendar: 10:15 to 10:45 sits across two appointments.
    google.addByHand(BOOKINGS, iso(MONDAY, '10:15'), iso(MONDAY, '10:45'));
    // In another calendar of the same account: not ours to read, and it changes nothing.
    google.addByHand('fr-busy@example.test', iso(MONDAY, '09:00'), iso(MONDAY, '12:00'));

    const res = await freeOn(ws, MONDAY, 2);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ timezone: TORONTO, appointment_minutes: 30 });
    expect(res.body.days.map((d) => d.date)).toEqual([MONDAY, TUESDAY]);
    expect(res.body.days[0]!.slots.map((s) => s.start)).toEqual(['09:00', '09:30', '11:00', '11:30'].map((t) => iso(MONDAY, t)));
    expect(res.body.days[0]!.slots[0]).toEqual({ start: iso(MONDAY, '09:00'), end: iso(MONDAY, '09:30') });
    expect(res.body.days[1]!.slots.map((s) => s.start)).toEqual([iso(TUESDAY, '09:00'), iso(TUESDAY, '09:30')]);

    const asked = google.requests.filter((r) => r.url.includes('freeBusy'));
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]!.body).items).toEqual([{ id: BOOKINGS }]);
    expect(asked[0]!.url).not.toMatch(/access-|refresh-/);
  });

  it('keeps the buffers free around what is already in the calendar', async () => {
    const { ws } = await bookable('fr-buffer', { ...SETTINGS, buffer_before_minutes: 15, buffer_after_minutes: 15 });
    // Starts are 45 minutes apart: 9:00, 9:45, 10:30, 11:15. Busy 10:05 to 10:20.
    google.addByHand(BOOKINGS, iso(MONDAY, '10:05'), iso(MONDAY, '10:20'));
    const res = await freeOn(ws, MONDAY);
    // 9:45 ends 10:15 inside it; 10:30 needs 10:15 to 10:30 free and 10:20 is not.
    expect(res.body.days[0]!.slots.map((s) => s.start)).toEqual([iso(MONDAY, '09:00'), iso(MONDAY, '11:15')]);
  });

  it('offers nothing on a day without booking hours', async () => {
    const { ws } = await bookable('fr-closed');
    const wednesday = shiftDate(MONDAY, 2).date;
    expect((await freeOn(ws, wednesday)).body.days).toEqual([{ date: wednesday, slots: [] }]);
  });

  it('counts a booking of ours that is still being made as taken', async () => {
    const { ws } = await bookable('fr-pending');
    await adminDb.booking.create({ data: { tenantId: ws.workspaceId, calendarId: BOOKINGS, status: 'pending', startsAt: at(MONDAY, '09:00'), endsAt: at(MONDAY, '09:30'), timezone: TORONTO, callerName: 'In flight' } });
    // One that was cut off long ago holds nothing here: the calendar is what says.
    await adminDb.booking.create({ data: { tenantId: ws.workspaceId, calendarId: BOOKINGS, status: 'pending', startsAt: at(MONDAY, '11:00'), endsAt: at(MONDAY, '11:30'), timezone: TORONTO, callerName: 'Cut off', createdAt: new Date(Date.now() - 10 * 60_000) } });
    const starts = (await freeOn(ws, MONDAY)).body.days[0]!.slots.map((s) => s.start);
    expect(starts).not.toContain(iso(MONDAY, '09:00'));
    expect(starts).toContain(iso(MONDAY, '11:00'));
  });

  it('does not count a booking still being made on another calendar', async () => {
    const { ws, who } = await bookable('fr-other-calendar');
    await adminDb.booking.create({
      data: { tenantId: ws.workspaceId, calendarId: who.email, status: 'pending', startsAt: at(MONDAY, '09:00'), endsAt: at(MONDAY, '09:30'), timezone: TORONTO, callerName: 'On the old calendar' },
    });
    expect((await freeOn(ws, MONDAY)).body.days[0]!.slots.map((s) => s.start)).toContain(iso(MONDAY, '09:00'));
  });

  it('answers 503, not 500, when the calendar refuses the question itself', async () => {
    const { ws } = await bookable('fr-refused');
    const real = google.fetch;
    (app.get(GoogleCalendarGateway) as unknown as { fetch: FakeGoogle['fetch'] }).fetch = async (url, init) =>
      url.endsWith('/freeBusy') ? new Response(JSON.stringify({ error: { code: 400, errors: [{ reason: 'badRequest' }] } }), { status: 400 }) : real(url, init);
    expect(await freeOn(ws, MONDAY)).toMatchObject({ status: 503, body: { code: 'UPSTREAM_UNAVAILABLE' } });
  });

  it('answers 503 when the calendar is unreachable, and asks for a reconnect or a new choice when Google says so', async () => {
    const { ws, who } = await bookable('fr-errors');
    google.down.add('freeBusy');
    expect(await freeOn(ws, MONDAY)).toMatchObject({ status: 503, body: { code: 'UPSTREAM_UNAVAILABLE' } });
    expect((await adminDb.calendarConnection.findUnique({ where: { tenantId: ws.workspaceId } }))!.status).toBe('active');
    google.down.clear();

    // The business deleted the chosen calendar.
    who.calendars.find((c) => c.id === BOOKINGS)!.deleted = true;
    expect(await freeOn(ws, MONDAY)).toMatchObject({ status: 409, body: { code: 'CALENDAR_NOT_SELECTED' } });

    google.revokeGrantOf(who);
    expect(await freeOn(ws, MONDAY)).toMatchObject({ status: 409, body: { code: 'CALENDAR_RECONNECT_REQUIRED' } });
    expect((await adminDb.calendarConnection.findUnique({ where: { tenantId: ws.workspaceId } }))!.status).toBe('needs_reconnect');
  });

  it('refuses a range it does not serve, and another workspace’s member', async () => {
    const { ws } = await bookable('fr-range');
    const headers = await auth(ws.sub, ws.workspaceId);
    expect((await call('GET', '/booking/availability?days=15', headers)).status).toBe(422);
    expect((await call('GET', '/booking/availability?from=next-week', headers)).status).toBe(422);
    // Shaped like a date, and not one: no day 31 in February, no year the calendar can read.
    expect((await call('GET', '/booking/availability?from=2026-02-31', headers)).status).toBe(422);
    expect((await call('GET', '/booking/availability?from=9999-12-31&days=14', headers)).status).toBe(422);
    expect((await call('GET', '/booking/availability', headers)).status).toBe(200);
    const stranger = await createWorkspace('fr-stranger');
    expect((await call('GET', `/booking/availability?from=${MONDAY}`, await auth(stranger.sub, ws.workspaceId))).status).toBe(403);
  });
});

describe('making a booking (exit check)', () => {
  it('creates the event in the chosen calendar under the booking’s own id and records it confirmed', async () => {
    const { ws } = await bookable('mk-ok');
    const input = request(ws, at(MONDAY, '09:30'), { name: 'Dana Lee', phone: '+14165550123', email: 'dana@example.test', notes: 'First visit' });
    const outcome = await bookings.book(input);
    expect(outcome).toMatchObject({ status: 'confirmed', repeated: false });
    if (outcome.status !== 'confirmed') throw new Error('unreachable');
    expect(outcome.start.toISOString()).toBe(iso(MONDAY, '09:30'));
    expect(outcome.end.toISOString()).toBe(iso(MONDAY, '10:00'));

    const [row] = await rows(ws);
    expect(row).toMatchObject({ id: outcome.bookingId, status: 'confirmed', calendarId: BOOKINGS, callerName: 'Dana Lee', callerPhone: '+14165550123', callerEmail: 'dana@example.test', notes: 'First visit', toolCallId: input.toolCallId, callId: input.callId, failureReason: null, timezone: TORONTO });
    expect(row!.settledAt).toBeInstanceOf(Date);
    expect(row!.eventLink).toContain(eventIdFor(row!.id));

    expect(google.inserts).toHaveLength(1);
    const sent = google.inserts[0]!;
    expect(sent.calendarId).toBe(BOOKINGS);
    expect(sent.sendUpdates).toBe('all');
    expect(sent.body).toMatchObject({
      id: eventIdFor(row!.id),
      summary: 'Appointment with Dana Lee',
      start: { dateTime: iso(MONDAY, '09:30'), timeZone: TORONTO },
      end: { dateTime: iso(MONDAY, '10:00'), timeZone: TORONTO },
      attendees: [{ email: 'dana@example.test' }],
    });
    expect(String(sent.body.description)).toContain('+14165550123');
    // The time is gone from the next availability answer.
    expect((await freeOn(ws, MONDAY)).body.days[0]!.slots.map((s) => s.start)).not.toContain(iso(MONDAY, '09:30'));
  });

  it('books without an email, and then invites nobody', async () => {
    const { ws } = await bookable('mk-noemail');
    expect((await bookings.book(request(ws, at(MONDAY, '09:00')))).status).toBe('confirmed');
    expect(google.inserts[0]!.sendUpdates).toBe('none');
    expect(google.inserts[0]!.body).not.toHaveProperty('attendees');
  });

  it('checks the calendar again right before creating the event', async () => {
    const { ws } = await bookable('mk-recheck');
    expect((await freeOn(ws, MONDAY)).body.days[0]!.slots.map((s) => s.start)).toContain(iso(MONDAY, '10:00'));
    // After the agent read the free times, someone put a meeting there by hand.
    google.addByHand(BOOKINGS, iso(MONDAY, '10:10'), iso(MONDAY, '10:40'));
    const outcome = await bookings.book(request(ws, at(MONDAY, '10:00')));
    expect(outcome).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
    expect(google.inserts).toHaveLength(0);
    expect(await rows(ws)).toMatchObject([{ status: 'failed', failureReason: 'slot_taken' }]);
    // A failed attempt holds nothing: the time next to it can still be booked.
    expect((await bookings.book(request(ws, at(MONDAY, '11:00')))).status).toBe('confirmed');
  });

  it('refuses a time the settings do not offer, before anything is recorded or asked', async () => {
    const { ws } = await bookable('mk-notslot', { ...SETTINGS, min_notice_minutes: 0, max_days_ahead: 30 });
    const before = google.requests.length;
    expect(await bookings.book(request(ws, at(MONDAY, '09:10')))).toEqual({ status: 'not_confirmed', reason: 'not_a_slot', bookingId: null });
    expect(await bookings.book(request(ws, at(MONDAY, '12:00')))).toMatchObject({ reason: 'not_a_slot' });
    expect(await bookings.book(request(ws, at(shiftDate(MONDAY, 2).date, '09:00')))).toMatchObject({ reason: 'not_a_slot' });
    expect(await bookings.book(request(ws, at(shiftDate(MONDAY, 35).date, '09:00')))).toMatchObject({ reason: 'too_far' });
    // A real start time that has already passed.
    expect(await bookings.book({ ...request(ws, at(MONDAY, '09:00')), now: at(MONDAY, '09:05') })).toMatchObject({ reason: 'too_soon' });
    expect(await rows(ws)).toEqual([]);
    expect(google.requests.length).toBe(before);
  });

  it('holds back a time sooner than the notice', async () => {
    const { ws } = await bookable('mk-notice', { ...SETTINGS, min_notice_minutes: 120 });
    expect(await bookings.book({ ...request(ws, at(MONDAY, '10:00')), now: at(MONDAY, '08:30') })).toMatchObject({ status: 'not_confirmed', reason: 'too_soon' });
    expect((await bookings.book({ ...request(ws, at(MONDAY, '11:00')), now: at(MONDAY, '08:30') })).status).toBe('confirmed');
  });

  it('says why when booking is not set up, without recording anything', async () => {
    const ws = await createWorkspace('mk-setup');
    const headers = await auth(ws.sub, ws.workspaceId);
    expect(await bookings.book(request(ws, at(MONDAY, '09:00')))).toEqual({ status: 'not_confirmed', reason: 'booking_not_configured', bookingId: null });
    await call('PUT', '/booking/settings', headers, SETTINGS);
    expect(await bookings.book(request(ws, at(MONDAY, '09:00')))).toMatchObject({ reason: 'calendar_not_connected' });
    await connect(ws, account('mk-setup@example.test'), null);
    expect(await bookings.book(request(ws, at(MONDAY, '09:00')))).toMatchObject({ reason: 'calendar_not_selected' });
    expect(await rows(ws)).toEqual([]);
    expect(google.inserts).toEqual([]);
  });
});

describe('double-booking protection', () => {
  it('gives one time to one of two callers who ask at the same moment', async () => {
    const { ws } = await bookable('db-race');
    google.insertDelayMs = 150;
    const slot = at(MONDAY, '09:00');
    const outcomes = await Promise.all([bookings.book(request(ws, slot, { name: 'First caller' })), bookings.book(request(ws, slot, { name: 'Second caller' }))]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['confirmed', 'not_confirmed']);
    expect(outcomes.find((o) => o.status === 'not_confirmed')).toMatchObject({ reason: 'slot_taken' });
    expect(google.inserts).toHaveLength(1);
    expect(google.liveEvents(BOOKINGS)).toHaveLength(1);
    expect((await rows(ws)).map((r) => r.status).sort()).toEqual(['confirmed', 'failed']);
  });

  it('books five different times asked for at once, one after another, all of them', async () => {
    const { ws } = await bookable('db-serial');
    google.insertDelayMs = 50;
    const times = ['09:00', '09:30', '10:00', '10:30', '11:00'];
    const outcomes = await Promise.all(times.map((t) => bookings.book(request(ws, at(MONDAY, t)))));
    expect(outcomes.map((o) => o.status)).toEqual(times.map(() => 'confirmed'));
    expect(google.liveEvents(BOOKINGS)).toHaveLength(5);
  });

  it('refuses a booking that cannot get its turn in time, and creates nothing', async () => {
    const { ws } = await bookable('db-busy');
    const redis = app.get(RedisCache);
    const key = redisKeys.bookingLock(ws.workspaceId);
    expect(await redis.acquireLock(key, 'someone-else', 30)).toBe(true);
    try {
      const started = Date.now();
      expect(await bookings.book(request(ws, at(MONDAY, '09:00')))).toEqual({ status: 'not_confirmed', reason: 'busy', bookingId: null });
      expect(Date.now() - started).toBeGreaterThanOrEqual(3_500);
      expect(google.inserts).toEqual([]);
      expect(await rows(ws)).toEqual([]);
    } finally {
      await redis.releaseLock(key, 'someone-else');
    }
    // The turn it could not get belonged to someone else: it is not freed by the refusal.
    expect((await bookings.book(request(ws, at(MONDAY, '09:00')))).status).toBe('confirmed');
  }, 15_000);

  it('cannot hold two overlapping bookings on one calendar even with no lock at all', async () => {
    const { ws } = await bookable('db-constraint');
    const row = (startsAt: string, endsAt: string, status: 'pending' | 'confirmed' | 'failed' | 'cancelled') =>
      adminDb.booking.create({ data: { tenantId: ws.workspaceId, calendarId: BOOKINGS, status, startsAt: at(MONDAY, startsAt), endsAt: at(MONDAY, endsAt), timezone: TORONTO, callerName: 'x' } });
    await row('09:00', '09:30', 'confirmed');
    await expect(row('09:00', '09:30', 'pending')).rejects.toThrow(/bookings_no_overlap_excl|exclusion/i);
    await expect(row('09:15', '09:45', 'confirmed')).rejects.toThrow(/bookings_no_overlap_excl|exclusion/i);
    // Back to back is not an overlap, and an attempt that failed or was cancelled holds nothing.
    await row('09:30', '10:00', 'pending');
    await row('09:00', '09:30', 'failed');
    await row('09:00', '09:30', 'cancelled');
    // The same time on another calendar, or in another workspace, is its own.
    await adminDb.booking.create({ data: { tenantId: ws.workspaceId, calendarId: 'other@example.test', status: 'confirmed', startsAt: at(MONDAY, '09:00'), endsAt: at(MONDAY, '09:30'), timezone: TORONTO, callerName: 'x' } });
    const other = await createWorkspace('db-constraint-2');
    await adminDb.booking.create({ data: { tenantId: other.workspaceId, calendarId: BOOKINGS, status: 'confirmed', startsAt: at(MONDAY, '09:00'), endsAt: at(MONDAY, '09:30'), timezone: TORONTO, callerName: 'x' } });
  });

  it('asks the calendar about every booking around a time at once', async () => {
    const { ws } = await bookable('db-parallel');
    for (const time of ['10:00', '10:30', '11:00']) expect((await bookings.book(request(ws, at(MONDAY, time)))).status).toBe('confirmed');
    // An hour kept free either side from now on: a booking of 10:30 has all three around it.
    expect((await call('PUT', '/booking/settings', await auth(ws.sub, ws.workspaceId), { ...SETTINGS, buffer_before_minutes: 60, buffer_after_minutes: 60 })).status).toBe(200);
    const real = google.fetch;
    let open = 0;
    let most = 0;
    (app.get(GoogleCalendarGateway) as unknown as { fetch: FakeGoogle['fetch'] }).fetch = async (url, init) => {
      if (!/\/events\/[^/]+$/.test(new URL(url).pathname)) return real(url, init);
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 150));
      open -= 1;
      return real(url, init);
    };
    expect(await bookings.book(request(ws, at(MONDAY, '10:30'), { name: 'In the middle' }))).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
    expect(most).toBe(3);
  });

  it('never answers confirmed for a row someone else wrote off while its event was on its way', async () => {
    const { ws } = await bookable('db-displaced');
    google.insertDelayMs = 300;
    const first = bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Slow' }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    // What a second booking would do had the lock been lost: write the open attempt off and take the time.
    const [open] = await rows(ws);
    expect(open).toMatchObject({ status: 'pending' });
    await adminDb.booking.update({ where: { id: open!.id }, data: { status: 'failed', failureReason: 'abandoned' } });
    await adminDb.booking.create({ data: { tenantId: ws.workspaceId, calendarId: BOOKINGS, status: 'confirmed', startsAt: at(MONDAY, '09:00'), endsAt: at(MONDAY, '09:30'), timezone: TORONTO, callerName: 'Got in' } });

    expect(await first).toEqual({ status: 'not_confirmed', reason: 'abandoned', bookingId: open!.id });
    expect((await rows(ws)).map((r) => r.status)).toEqual(['failed', 'confirmed']);
    expect(app.get(OpsAlertService).recent.at(-1)).toMatchObject({ kind: 'booking_event_without_booking', fields: { booking_id: open!.id } });
  });

  it('puts back a row written off while its event was on its way, when the time is still its own', async () => {
    const { ws } = await bookable('db-restored');
    google.insertDelayMs = 300;
    const first = bookings.book(request(ws, at(MONDAY, '09:00')));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const [open] = await rows(ws);
    await adminDb.booking.update({ where: { id: open!.id }, data: { status: 'failed', failureReason: 'abandoned' } });
    expect(await first).toMatchObject({ status: 'confirmed', bookingId: open!.id });
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed', failureReason: null }]);
  });

  it('keeps two workspaces’ bookings of the same time apart', async () => {
    const a = await bookable('db-iso-a');
    const b = await bookable('db-iso-b', SETTINGS, 'second-business@group.calendar.google.com');
    const slot = at(MONDAY, '09:00');
    const outcomes = await Promise.all([bookings.book(request(a.ws, slot)), bookings.book(request(b.ws, slot))]);
    expect(outcomes.map((o) => o.status)).toEqual(['confirmed', 'confirmed']);
    expect(await rows(a.ws)).toHaveLength(1);
    expect(await rows(b.ws)).toHaveLength(1);
  });
});

describe('a repeated request', () => {
  it('answers the platform’s retry of a tool call with the first attempt’s booking, while it runs and afterwards', async () => {
    const { ws } = await bookable('rp-retry');
    google.insertDelayMs = 300;
    const input = request(ws, at(MONDAY, '09:00'));
    // The retry arrives while the first attempt is still at Google (ADR 0050, finding 15).
    const [first, retry] = await Promise.all([bookings.book(input), new Promise((r) => setTimeout(r, 100)).then(() => bookings.book({ ...input }))]);
    expect(first.status).toBe('confirmed');
    expect(retry).toMatchObject({ status: 'confirmed', bookingId: first.bookingId });
    const later = await bookings.book({ ...input });
    expect(later).toMatchObject({ status: 'confirmed', bookingId: first.bookingId, repeated: true });
    expect(google.inserts).toHaveLength(1);
    expect(await rows(ws)).toHaveLength(1);
  });

  it('repeats a refusal the same way, without asking the calendar again', async () => {
    const { ws } = await bookable('rp-refusal');
    google.addByHand(BOOKINGS, iso(MONDAY, '09:00'), iso(MONDAY, '09:30'));
    const input = request(ws, at(MONDAY, '09:00'));
    const first = await bookings.book(input);
    expect(first).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
    const asked = google.requests.length;
    expect(await bookings.book({ ...input })).toEqual(first);
    expect(google.requests.length).toBe(asked);
    expect(await rows(ws)).toHaveLength(1);
  });

  it('answers the model asking again for the time this call already holds with that booking', async () => {
    const { ws } = await bookable('rp-again');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00'), { callId: 'call-again' }));
    // A new tool call id: the model called the tool a second time (ADR 0050, finding 16).
    const again = await bookings.book(request(ws, at(MONDAY, '09:00'), { callId: 'call-again' }));
    expect(again).toMatchObject({ status: 'confirmed', bookingId: first.bookingId, repeated: true });
    expect(google.inserts).toHaveLength(1);
    // Another call asking for it is simply too late.
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { callId: 'call-other' }))).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
    // The same call may book a different time.
    expect((await bookings.book(request(ws, at(MONDAY, '09:30'), { callId: 'call-again' }))).status).toBe('confirmed');
  });
});

describe('an attempt the calendar did not answer', () => {
  it('stays pending and unconfirmed, and is found confirmed when the event did get created', async () => {
    const { ws } = await bookable('un-created');
    google.down.add('insertAnswerLost');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Lost answer' }));
    expect(first).toMatchObject({ status: 'not_confirmed', reason: 'calendar_unavailable' });
    expect(await rows(ws)).toMatchObject([{ id: first.bookingId, status: 'pending' }]);
    google.down.clear();

    // The next caller wants the same time: the calendar is asked about the open attempt first.
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Next caller' }))).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
    const settled = await rows(ws);
    expect(settled.find((r) => r.id === first.bookingId)).toMatchObject({ status: 'confirmed', failureReason: null });
    expect(google.liveEvents(BOOKINGS)).toHaveLength(1);
    // The first request's own retry now hears the truth.
    expect(await bookings.book({ ...request(ws, at(MONDAY, '09:00')), toolCallId: settled.find((r) => r.id === first.bookingId)!.toolCallId! })).toMatchObject({ status: 'confirmed', bookingId: first.bookingId });
  });

  it('is written off when the event was never created, and the time goes to the next caller', async () => {
    const { ws } = await bookable('un-lost');
    google.down.add('insert');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00')));
    expect(first).toMatchObject({ status: 'not_confirmed', reason: 'calendar_unavailable' });
    google.down.clear();
    await ageOpenAttempts(ws);

    const next = await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Next caller' }));
    expect(next.status).toBe('confirmed');
    const all = await rows(ws);
    expect(all.find((r) => r.id === first.bookingId)).toMatchObject({ status: 'failed', failureReason: 'abandoned' });
    expect(google.liveEvents(BOOKINGS)).toHaveLength(1);
  });

  it('lets the same call have the time once the calendar says its cut-off attempt created nothing', async () => {
    const { ws } = await bookable('un-same-call');
    google.down.add('insert');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00'), { callId: 'call-cut' }));
    expect(first).toMatchObject({ status: 'not_confirmed', reason: 'calendar_unavailable' });
    google.down.clear();

    // Asked again at once, the event could still be on its way: the attempt keeps the time.
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { callId: 'call-cut' }))).toEqual({ status: 'not_confirmed', reason: 'calendar_unavailable', bookingId: first.bookingId });
    expect(await rows(ws)).toMatchObject([{ status: 'pending' }]);
    await ageOpenAttempts(ws);

    // The model asks again on the same call: a new tool call, the same time.
    const began = Date.now();
    const again = await bookings.book(request(ws, at(MONDAY, '09:00'), { callId: 'call-cut' }));
    expect(again.status).toBe('confirmed');
    expect(again.bookingId).not.toBe(first.bookingId);
    expect(Date.now() - began).toBeLessThan(3_000);
    expect((await rows(ws)).map((r) => [r.status, r.failureReason])).toEqual([['failed', 'abandoned'], ['confirmed', null]]);
    expect(google.liveEvents(BOOKINGS)).toHaveLength(1);
  });

  it('answers the same call with its cut-off attempt when the event did get created', async () => {
    const { ws } = await bookable('un-same-call-made');
    google.down.add('insertAnswerLost');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00'), { callId: 'call-made' }));
    google.down.clear();
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { callId: 'call-made' }))).toMatchObject({ status: 'confirmed', bookingId: first.bookingId, repeated: true });
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed' }]);
    expect(google.inserts).toHaveLength(1);
  });

  it('answers the platform’s retry of a cut-off tool call from the calendar, and never books under it twice', async () => {
    const { ws } = await bookable('un-retry');
    google.down.add('insert');
    const input = request(ws, at(MONDAY, '09:00'));
    const first = await bookings.book(input);
    google.down.clear();
    // Too soon to say "not booked": the event may still arrive.
    expect(await bookings.book({ ...input })).toEqual({ status: 'not_confirmed', reason: 'calendar_unavailable', bookingId: first.bookingId });
    expect(await rows(ws)).toMatchObject([{ status: 'pending' }]);
    await ageOpenAttempts(ws);
    expect(await bookings.book({ ...input })).toEqual({ status: 'not_confirmed', reason: 'abandoned', bookingId: first.bookingId });
    expect(await rows(ws)).toMatchObject([{ status: 'failed', failureReason: 'abandoned' }]);
    expect(google.liveEvents(BOOKINGS)).toHaveLength(0);
  });

  it('keeps the time of a fresh attempt whose event is not there yet, and finds it once it arrives', async () => {
    const { ws } = await bookable('un-late');
    google.down.add('insert');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Late event' }));
    google.down.clear();

    // The calendar says "no event", and the request we stopped waiting for may still create one.
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Next caller' }))).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
    expect((await rows(ws)).find((r) => r.id === first.bookingId)!.status).toBe('pending');
    expect(google.inserts).toEqual([]);

    // It does: the event lands after the calendar was first asked.
    google.arrive(BOOKINGS, eventIdFor(first.bookingId!), at(MONDAY, '09:00'), at(MONDAY, '09:30'));
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Third caller' }))).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
    expect((await rows(ws)).find((r) => r.id === first.bookingId)!.status).toBe('confirmed');
    expect(google.liveEvents(BOOKINGS)).toHaveLength(1);
  });

  it('sends no event when the caller has too little time left to hear the answer', async () => {
    const { ws } = await bookable('un-deadline');
    const out = await bookings.book({ ...request(ws, at(MONDAY, '09:00')), answerBy: Date.now() + 1_000 });
    expect(out).toMatchObject({ status: 'not_confirmed', reason: 'calendar_unavailable' });
    expect(await rows(ws)).toMatchObject([{ status: 'failed', failureReason: 'calendar_unavailable' }]);
    expect(google.inserts).toEqual([]);
    expect((await bookings.book(request(ws, at(MONDAY, '09:00')))).status).toBe('confirmed');
  });

  it('refuses a start that is not a time at all, without recording anything', async () => {
    const { ws } = await bookable('un-nodate');
    expect(await bookings.book({ ...request(ws, at(MONDAY, '09:00')), details: { start: 'soon', name: 'No date' } })).toEqual({ status: 'not_confirmed', reason: 'not_a_slot', bookingId: null });
    expect(await rows(ws)).toEqual([]);
  });

  it('holds its time while the calendar still cannot say', async () => {
    const { ws } = await bookable('un-unknown');
    google.down.add('insert');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00')));
    google.down.add('eventGet');
    expect(await bookings.book(request(ws, at(MONDAY, '09:00')))).toMatchObject({ status: 'not_confirmed', reason: 'calendar_unavailable' });
    expect((await rows(ws)).find((r) => r.id === first.bookingId)!.status).toBe('pending');
    expect(google.liveEvents(BOOKINGS)).toHaveLength(0);
  });

  it('records the free/busy check failing as a failed attempt that holds nothing', async () => {
    const { ws } = await bookable('un-freebusy');
    google.down.add('freeBusy');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00')));
    expect(first).toMatchObject({ status: 'not_confirmed', reason: 'calendar_unavailable' });
    expect(await rows(ws)).toMatchObject([{ status: 'failed', failureReason: 'calendar_unavailable' }]);
    expect(google.inserts).toEqual([]);
    google.down.clear();
    expect((await bookings.book(request(ws, at(MONDAY, '09:00')))).status).toBe('confirmed');
  });
});

describe('what the business does in its own calendar', () => {
  it('frees the time of an appointment whose event the business deleted', async () => {
    const { ws } = await bookable('own-deleted');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00')));
    if (first.status !== 'confirmed') throw new Error('expected a booking');
    google.removeEvent(BOOKINGS, eventIdFor(first.bookingId));
    expect((await freeOn(ws, MONDAY)).body.days[0]!.slots.map((s) => s.start)).toContain(iso(MONDAY, '09:00'));

    const next = await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Takes the freed time' }));
    expect(next.status).toBe('confirmed');
    expect((await rows(ws)).map((r) => r.status)).toEqual(['cancelled', 'confirmed']);
  });

  it('follows an appointment the business moved: the old time is free, the new one is taken', async () => {
    const { ws } = await bookable('own-moved');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00')));
    if (first.status !== 'confirmed') throw new Error('expected a booking');
    google.moveEvent(BOOKINGS, eventIdFor(first.bookingId), iso(MONDAY, '11:00'), iso(MONDAY, '11:30'));
    expect((await freeOn(ws, MONDAY)).body.days[0]!.slots.map((s) => s.start)).toContain(iso(MONDAY, '09:00'));

    expect((await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Takes the old time' }))).status).toBe('confirmed');
    expect((await rows(ws))[0]).toMatchObject({ id: first.bookingId, status: 'confirmed', startsAt: at(MONDAY, '11:00'), endsAt: at(MONDAY, '11:30') });
    expect(await bookings.book(request(ws, at(MONDAY, '11:00'), { name: 'Too late' }))).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
  });

  it('cancels nothing when the calendar itself cannot be found', async () => {
    const { ws, who } = await bookable('own-unreachable');
    const first = await bookings.book(request(ws, at(MONDAY, '09:00')));
    expect(first.status).toBe('confirmed');
    const calendar = who.calendars.find((c) => c.id === BOOKINGS)!;
    calendar.deleted = true;
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'While it is gone' }))).toMatchObject({ status: 'not_confirmed', reason: 'calendar_not_selected' });
    expect((await rows(ws))[0]).toMatchObject({ id: first.bookingId, status: 'confirmed' });

    // The calendar comes back with its events: the appointment still holds its time.
    calendar.deleted = false;
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'After it is back' }))).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });
  });

  it('marks the connection for a reconnect when Google refuses the grant mid-booking', async () => {
    const { ws, who } = await bookable('own-revoked');
    google.revokeGrantOf(who);
    expect(await bookings.book(request(ws, at(MONDAY, '09:00')))).toEqual({ status: 'not_confirmed', reason: 'calendar_reconnect_required', bookingId: null });
    expect((await adminDb.calendarConnection.findUnique({ where: { tenantId: ws.workspaceId } }))!.status).toBe('needs_reconnect');
    expect(await rows(ws)).toEqual([]);
  });

  it('refuses when the chosen calendar was deleted, with the attempt on record', async () => {
    const { ws, who } = await bookable('own-gone');
    who.calendars.find((c) => c.id === BOOKINGS)!.deleted = true;
    expect(await bookings.book(request(ws, at(MONDAY, '09:00')))).toMatchObject({ status: 'not_confirmed', reason: 'calendar_not_selected' });
    expect(await rows(ws)).toMatchObject([{ status: 'failed', failureReason: 'calendar_not_selected' }]);
  });
});

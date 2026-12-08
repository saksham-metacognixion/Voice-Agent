import { adminDb } from '@portal/db';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { type BookingSettings, localClock, shiftDate, zonedInstant } from '@portal/schemas';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OpsAlertService } from '../src/modules/alerts';
import { type BookInput, BookingFollowUpService, BookingService, eventIdFor } from '../src/modules/booking';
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
      start: { dateTime: iso(MONDAY, '09:30'), timeZone: TORONTO },
      end: { dateTime: iso(MONDAY, '10:00'), timeZone: TORONTO },
      attendees: [{ email: 'dana@example.test' }],
    });
    // The caller is a guest on this event: the title names the business for them and the caller for the business (3 Dec QA).
    const business = (await adminDb.tenant.findUniqueOrThrow({ where: { id: ws.workspaceId }, select: { name: true } })).name;
    expect(sent.body.summary).toBe(`Appointment at ${business}: Dana Lee`);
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
    google.insertDelayMs = 800;
    const first = bookings.book(request(ws, at(MONDAY, '09:00'), { name: 'Slow' }));
    // Waited for, not timed: on a slow CI runner the claim was not written 150 ms in (7 Dec).
    let open = (await rows(ws))[0];
    for (let waited = 0; !open && waited < 5000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      open = (await rows(ws))[0];
    }
    // What a second booking would do had the lock been lost: write the open attempt off and take the time.
    expect(open).toMatchObject({ status: 'pending' });
    await adminDb.booking.update({ where: { id: open!.id }, data: { status: 'failed', failureReason: 'abandoned' } });
    await adminDb.booking.create({ data: { tenantId: ws.workspaceId, calendarId: BOOKINGS, status: 'confirmed', startsAt: at(MONDAY, '09:00'), endsAt: at(MONDAY, '09:30'), timezone: TORONTO, callerName: 'Got in' } });

    expect(await first).toEqual({ status: 'not_confirmed', reason: 'abandoned', bookingId: open!.id });
    expect((await rows(ws)).map((r) => r.status)).toEqual(['failed', 'confirmed']);
    expect(app.get(OpsAlertService).recent.at(-1)).toMatchObject({ kind: 'booking_event_without_booking', fields: { booking_id: open!.id } });
  });

  it('puts back a row written off while its event was on its way, when the time is still its own', async () => {
    const { ws } = await bookable('db-restored');
    google.insertDelayMs = 800;
    const first = bookings.book(request(ws, at(MONDAY, '09:00')));
    let open = (await rows(ws))[0];
    for (let waited = 0; !open && waited < 5000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      open = (await rows(ws))[0];
    }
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

/*
 * ADR 0050: the two routes the agent's tools post to during a call. The voice gateway is
 * the harness's stand-in, so a signature verifies unless a test says otherwise.
 */
describe("the agent's booking tools", () => {
  type ToolBody = { status: string; spoken_email?: string; date?: string; time?: string; day?: string; spoken_time?: string; times?: string[]; spoken_times?: string[]; requested_free?: boolean; more?: boolean; say: string };

  /** The envelope the platform posts: the call, the tool's name, the model's arguments (ADR 0050, findings 1 to 5). */
  const envelope = (ws: TestWorkspace | null, tool: string, args: Record<string, unknown>, over: { callId?: string; toolCallId?: string | null; platformAgentId?: string; callerNumber?: string; turns?: { role: 'agent' | 'user'; content: string }[]; earlier?: Record<string, unknown>[]; offered?: boolean } = {}) => ({
    name: tool,
    args,
    call: {
      call_id: over.callId ?? `call_${randomUUID()}`,
      agent_id: over.platformAgentId ?? 'agent_platform',
      metadata: ws ? { tenant_id: ws.workspaceId, agent_id: randomUUID(), version_no: 1, tier: 'standard', test: false } : {},
      retell_llm_dynamic_variables: { caller_number: over.callerNumber ?? '+14165550188' },
      access_token: 'join-credential',
      transcript_with_tool_calls: [
        { role: 'agent', content: 'Let me check.' },
        // What a booking needs to have happened first: the time returned by check_availability and said by the caller.
        ...(tool === 'book_appointment' && over.offered !== false && typeof args.date === 'string' && typeof args.time === 'string'
          ? [
              { role: 'tool_call_invocation', tool_call_id: 'check_1', name: 'check_availability', arguments: JSON.stringify({ date: args.date }), type: 'custom' },
              { role: 'tool_call_result', tool_call_id: 'check_1', content: JSON.stringify({ status: 'ok', date: args.date, times: [args.time] }) },
              // The caller says the time and no word: a word here would be read by the name check of every test.
              { role: 'user', content: args.time },
            ]
          : []),
        ...(over.earlier ?? []).map((made) => ({ role: 'tool_call_invocation', tool_call_id: `call_${randomUUID()}`, name: tool, arguments: JSON.stringify(made), type: 'custom' })),
        ...(over.turns ?? []),
        ...(over.toolCallId === null ? [] : [{ role: 'tool_call_invocation', tool_call_id: over.toolCallId ?? `call_${randomUUID()}`, name: tool, arguments: '{}', type: 'custom' }]),
      ],
    },
  });
  /** The agent said the address back and the caller agreed: what send_invitation needs to have happened. */
  const agreed = (spoken: string, reply = 'Yes.') => [
    { role: 'agent' as const, content: `Your email address is ${spoken}, is that right?` },
    { role: 'user' as const, content: reply },
  ];
  const DANA = agreed('d a n a at example dot test');
  const post = async (tool: string, payload: unknown) => {
    const res = await app.inject({ method: 'POST', url: `/webhooks/retell/tools/${tool}`, headers: { 'content-type': 'application/json', 'x-retell-signature': 'fake' }, payload: payload as object });
    return { status: res.statusCode, body: res.json() as ToolBody };
  };

  it('answers the free times of the date in the business’s own time, and none for a closed day', async () => {
    const { ws } = await bookable('tl-free');
    google.addByHand(BOOKINGS, iso(MONDAY, '09:30'), iso(MONDAY, '10:00'));
    const monday = await post('check_availability', envelope(ws, 'check_availability', { date: MONDAY }));
    expect(monday.status).toBe(200);
    // No time asked for: three spread over the day, said the way people say them (2 Dec QA).
    expect(monday.body).toMatchObject({ status: 'ok', date: MONDAY, times: ['09:00', '10:30', '11:30'], spoken_times: ['9 AM', '10:30 AM', '11:30 AM'], more: true });
    expect(monday.body.day).toMatch(/^Monday, [A-Z][a-z]+ \d{1,2}$/);
    expect(monday.body.say).toContain(monday.body.day);
    // No YYYY-MM-DD and no 24-hour time ("10:30 AM" is the spoken form).
    expect(monday.body.say).not.toMatch(/\d{4}-\d{2}-\d{2}|\b\d{1,2}:\d{2}\b(?!\s?[AP]M)/);

    // A busy time asked for: the nearest three, and a "not free"; a free one: that time alone.
    const busy = await post('check_availability', envelope(ws, 'check_availability', { date: MONDAY, time: '09:30' }));
    expect(busy.body).toMatchObject({ times: ['09:00', '10:00', '10:30'], requested_free: false });
    expect(busy.body.say).toMatch(/not free/);
    const asked = await post('check_availability', envelope(ws, 'check_availability', { date: MONDAY, time: '10:00' }));
    expect(asked.body).toMatchObject({ times: ['10:00'], spoken_times: ['10 AM'], requested_free: true });
    // A time the model wrote some other way is no preference, never a refusal.
    expect((await post('check_availability', envelope(ws, 'check_availability', { date: MONDAY, time: '3 PM' }))).body).toMatchObject({ status: 'ok', times: ['09:00', '10:30', '11:30'] });

    const wednesday = await post('check_availability', envelope(ws, 'check_availability', { date: shiftDate(MONDAY, 2).date }));
    expect(wednesday.body).toMatchObject({ status: 'ok', times: [] });
    expect(wednesday.body.say).toMatch(/no free times/i);
  });

  it('books a returned time on the calendar, with the caller’s number and an invitation', async () => {
    const { ws } = await bookable('tl-book');
    const callId = `call_${randomUUID()}`;
    const res = await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '09:30', name: 'Dana Lee', email: 'Dana@Example.test', phone: '', notes: 'Cleaning' }, { callId, toolCallId: 'call_tool_1', turns: [{ role: 'user', content: "It's Dana Lee." }, ...DANA] }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'confirmed', date: MONDAY, time: '09:30', spoken_time: '9:30 AM' });
    expect(res.body.say).toMatch(/invitation/);
    // Booked is booked: no "the team will confirm", and the goodbye waits for the answer (2 Dec QA).
    expect(res.body.say).toMatch(/never say the team will confirm/);
    expect(res.body.say).toMatch(/wait for the answer before any goodbye/);
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed', startsAt: at(MONDAY, '09:30'), callerName: 'Dana Lee', callerEmail: 'dana@example.test', callerPhone: '+14165550188', notes: 'Cleaning', callId, toolCallId: 'call_tool_1', source: 'call' }]);
    expect(google.inserts).toHaveLength(1);
    expect(google.inserts[0]!.sendUpdates).toBe('all');
  });

  it('books nothing with an email address the caller has not said yes to: 7 Dec, "Can you spell it again?"', async () => {
    const { ws } = await bookable('tl-email-gate');
    const callId = `call_${randomUUID()}`;
    const args = { date: MONDAY, time: '09:30', name: '', email: 'sky.test411@gmail.com', phone: '' };
    const asked = await post('book_appointment', envelope(ws, 'book_appointment', args, { callId, turns: agreed('S K Y dot T E S T 4 1 1 at G M A I L dot com', 'Can you spell it again?') }));
    expect(asked).toMatchObject({ status: 200, body: { status: 'confirm_first', spoken_email: 's k y dot t e s t 4 1 1 at gmail dot com' } });
    expect(asked.body.say).toMatch(/Nothing is booked yet/);
    expect(asked.body.say).toMatch(/asked you to repeat or spell it/);
    // Never said back at all, a new spelling in reply, and a "no".
    expect((await post('book_appointment', envelope(ws, 'book_appointment', args, { callId, turns: [{ role: 'user', content: 'S k y test four one one at gmail dot com.' }] }))).body.status).toBe('confirm_first');
    expect((await post('book_appointment', envelope(ws, 'book_appointment', args, { callId, turns: agreed('s k y dot t e s t 4 1 1 at gmail dot com', "It's s k y t e s t four one one at gmail dot com.") }))).body.status).toBe('confirm_first');
    const refused = await post('book_appointment', envelope(ws, 'book_appointment', args, { callId, turns: agreed('s k y dot t e s t 4 1 1 at gmail dot com', 'No.') }));
    expect(refused.body.status).toBe('confirm_first');
    expect(refused.body.say).toMatch(/said that email address is not right/);
    expect(await rows(ws)).toEqual([]);
    expect(google.inserts).toHaveLength(0);

    // A yes earlier in the call still stands when other details came after it.
    const later = [...agreed('s k y t e s t 4 1 1 at gmail dot com'), { role: 'agent' as const, content: 'And a phone number?' }, { role: 'user' as const, content: 'No, thanks.' }, { role: 'agent' as const, content: 'No problem.' }, { role: 'agent' as const, content: 'What is it for?' }, { role: 'user' as const, content: 'A haircut.' }, { role: 'agent' as const, content: 'Thanks.' }];
    expect((await post('book_appointment', envelope(ws, 'book_appointment', { ...args, email: 'skytest411@gmail.com' }, { callId, turns: later }))).body.status).toBe('confirmed');
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed', callerEmail: 'skytest411@gmail.com', callerName: '' }]);
    expect(google.inserts[0]!.body.summary).not.toMatch(/:/);
  });

  it('books nothing at a time that was not offered and agreed to: 8 Dec, an appointment the caller never asked for', async () => {
    const { ws } = await bookable('tl-time-gate');
    const callId = `call_${randomUUID()}`;
    const args = { date: MONDAY, time: '09:30', name: 'Maya Thomas', email: '', phone: '' };
    const said = [
      { role: 'user' as const, content: 'I want to buy your voice agent. My budget is approved and I want to start next month.' },
      { role: 'agent' as const, content: 'May I have your full name, please?' },
      { role: 'user' as const, content: 'Maya Thomas.' },
    ];
    const check = (times: string[]) => [
      { role: 'tool_call_invocation', tool_call_id: 'own_check', name: 'check_availability', arguments: JSON.stringify({ date: MONDAY }), type: 'custom' },
      { role: 'tool_call_result', tool_call_id: 'own_check', content: JSON.stringify({ status: 'ok', date: MONDAY, times }) },
    ];
    const withCheck = (times: string[], turns: { role: 'agent' | 'user'; content: string }[]) => {
      const body = envelope(ws, 'book_appointment', args, { callId, turns, offered: false });
      body.call.transcript_with_tool_calls.splice(1, 0, ...(check(times) as never[]));
      return body;
    };

    // The call as it happened: no availability check before the booking.
    const unchecked = await post('book_appointment', envelope(ws, 'book_appointment', args, { callId, turns: said, offered: false }));
    expect(unchecked).toMatchObject({ status: 200, body: { status: 'time_first' } });
    expect(unchecked.body.say).toMatch(/If the caller has not asked for an appointment on this call, do not book one/);
    // The agent checked on its own for a date it chose and offered nothing.
    const unoffered = await post('book_appointment', withCheck(['09:30', '10:00'], said));
    expect(unoffered.body).toMatchObject({ status: 'time_first', spoken_time: '9:30 AM' });
    expect(unoffered.body.say).toMatch(/has not picked or agreed to that time/);
    // A time the check did not return.
    expect((await post('book_appointment', withCheck(['10:00'], [...said, { role: 'agent', content: 'I have 10 AM.' }, { role: 'user', content: 'Okay.' }]))).body.say).toMatch(/did not return that time/);
    expect(await rows(ws)).toEqual([]);
    expect(google.inserts).toHaveLength(0);

    // Offered and agreed to: booked.
    const agreedTo = await post('book_appointment', withCheck(['09:30', '10:00'], [...said, { role: 'agent', content: 'On Monday I have 9:30 AM or 10 AM. Which suits?' }, { role: 'user', content: 'The first one.' }]));
    expect(agreedTo.body.status).toBe('confirmed');
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed', callerName: 'Maya Thomas' }]);
  });

  it('asks once for a name the caller never said, then books without it: 7 Dec, a name made from the email address', async () => {
    const { ws } = await bookable('tl-name-gate');
    const callId = `call_${randomUUID()}`;
    const heard = [
      { role: 'agent' as const, content: 'May I have your full name, please?' },
      { role: 'user' as const, content: 'Yeah.' },
      { role: 'agent' as const, content: 'What email address should I send the invitation to?' },
      { role: 'user' as const, content: "It's s k y t e s t four one one at Gmail dot com." },
      ...agreed('s k y t e s t 4 1 1 at gmail dot com'),
    ];
    const args = { date: MONDAY, time: '09:30', name: 'sky test', email: 'skytest411@gmail.com', phone: '' };
    const first = await post('book_appointment', envelope(ws, 'book_appointment', args, { callId, turns: heard }));
    expect(first).toMatchObject({ status: 200, body: { status: 'name_first' } });
    expect(first.body.say).toMatch(/never taken from an email address/);
    expect(await rows(ws)).toEqual([]);

    // Asked again and told: the name the caller says is booked.
    const told = [...heard, { role: 'agent' as const, content: 'May I have your full name?' }, { role: 'user' as const, content: "It's Nina Carter." }];
    const named = await post('book_appointment', envelope(ws, 'book_appointment', { ...args, name: 'Nina Carter' }, { callId, turns: told, earlier: [args] }));
    expect(named.body.status).toBe('confirmed');
    expect(await rows(ws)).toMatchObject([{ callerName: 'Nina Carter' }]);

    // Asked again and not told: the same made-up name a second time books with none, and the agent is told to say so.
    const other = await bookable('tl-name-gate-2');
    const again = await post('book_appointment', envelope(other.ws, 'book_appointment', { ...args, time: '10:00' }, { turns: [...heard, { role: 'agent' as const, content: 'May I have your full name?' }, { role: 'user' as const, content: 'Yeah.' }], earlier: [args] }));
    expect(again.body.status).toBe('confirmed');
    expect(again.body.say).toMatch(/booked without a name: tell the caller the team will confirm their name/);
    expect(await rows(other.ws)).toMatchObject([{ callerName: '' }]);
  });

  it('answers the platform’s retry and the model asking again with the one booking', async () => {
    const { ws } = await bookable('tl-repeat');
    const args = { date: MONDAY, time: '10:00', name: 'Dana Lee' };
    const first = envelope(ws, 'book_appointment', args, { callId: 'call_repeat', toolCallId: 'call_tool_same' });
    expect((await post('book_appointment', first)).body.status).toBe('confirmed');
    expect((await post('book_appointment', first)).body.status).toBe('confirmed');
    expect((await post('book_appointment', envelope(ws, 'book_appointment', args, { callId: 'call_repeat', toolCallId: 'call_tool_new' }))).body.status).toBe('confirmed');
    expect(google.inserts).toHaveLength(1);
    expect(await rows(ws)).toHaveLength(1);
  });

  it('books each time when two invocations arrive under one id, and answers each with its own time', async () => {
    const { ws } = await bookable('tl-two');
    const book = (time: string) => post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time, name: 'Dana Lee' }, { callId: 'call_two', toolCallId: 'call_tool_shared' }));
    expect((await book('10:00')).body).toMatchObject({ status: 'confirmed', date: MONDAY, time: '10:00' });
    expect((await book('11:00')).body).toMatchObject({ status: 'confirmed', date: MONDAY, time: '11:00' });
    expect((await book('11:00')).body).toMatchObject({ status: 'confirmed', time: '11:00' });
    expect(google.inserts).toHaveLength(2);
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed', startsAt: at(MONDAY, '10:00') }, { status: 'confirmed', startsAt: at(MONDAY, '11:00') }]);
  });

  it('keeps no caller number that is not a number', async () => {
    const { ws } = await bookable('tl-withheld');
    expect((await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '09:00', name: 'Dana Lee' }, { callerNumber: 'anonymous' }))).body.status).toBe('confirmed');
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed', callerPhone: null }]);
    expect(String(google.inserts[0]!.body.description)).not.toMatch(/Phone/);
  });

  it('tells the model what to do next when the time is gone, in words of ours', async () => {
    const { ws } = await bookable('tl-taken');
    google.addByHand(BOOKINGS, iso(MONDAY, '09:00'), iso(MONDAY, '09:30'));
    const res = await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '09:00', name: 'Dana Lee' }));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('not_confirmed');
    expect(res.body.say).toMatch(/just been taken/);
    expect(JSON.stringify(res.body)).not.toMatch(/google|slot_taken|calendar_/i);
  });

  it('books nothing without a tool call id, and nothing from arguments it cannot read', async () => {
    const { ws } = await bookable('tl-nokey');
    const noKey = await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '09:00', name: 'Dana Lee' }, { toolCallId: null }));
    expect(noKey).toMatchObject({ status: 200, body: { status: 'not_confirmed' } });
    const badEmail = await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '09:00', name: 'Dana Lee', email: 'dana at example' }));
    expect(badEmail.body.status).toBe('not_confirmed');
    expect(badEmail.body.say).toMatch(/email address/);
    const badTime = await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '9am', name: 'Dana Lee' }));
    expect(badTime.body.status).toBe('not_confirmed');
    const badDate = await post('check_availability', envelope(ws, 'check_availability', { date: 'tomorrow' }));
    expect(badDate).toMatchObject({ status: 200, body: { status: 'unavailable', times: [] } });
    expect(await rows(ws)).toHaveLength(0);
    expect(google.inserts).toHaveLength(0);
  });

  it('finds the workspace from the platform agent when the call carries no metadata', async () => {
    const { ws } = await bookable('tl-agent');
    const platformAgentId = `agent_${randomUUID().replace(/-/g, '')}`;
    const agent = await adminDb.agent.create({ data: { tenantId: ws.workspaceId, name: 'Sophie', retellAgentId: platformAgentId } });
    const res = await post('book_appointment', envelope(null, 'book_appointment', { date: MONDAY, time: '11:00', name: 'Dana Lee' }, { platformAgentId }));
    expect(res.body.status).toBe('confirmed');
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed', agentId: agent.id }]);

    const stranger = await post('book_appointment', envelope(null, 'book_appointment', { date: MONDAY, time: '11:30', name: 'Dana Lee' }, { platformAgentId: 'agent_unknown' }));
    expect(stranger).toMatchObject({ status: 200, body: { status: 'not_confirmed' } });
    expect(await rows(ws)).toHaveLength(1);
  });

  it('says booking is not available when the workspace has not set it up, and when the calendar is down', async () => {
    const bare = await createWorkspace('tl-bare');
    const check = await post('check_availability', envelope(bare, 'check_availability', { date: MONDAY }));
    expect(check).toMatchObject({ status: 200, body: { status: 'unavailable', times: [] } });
    const book = await post('book_appointment', envelope(bare, 'book_appointment', { date: MONDAY, time: '09:00', name: 'Dana Lee' }));
    expect(book).toMatchObject({ status: 200, body: { status: 'not_confirmed' } });
    expect(book.body.say).toMatch(/cannot be booked on this call/);

    const { ws } = await bookable('tl-down');
    google.down.add('freeBusy');
    const down = await post('check_availability', envelope(ws, 'check_availability', { date: MONDAY }));
    expect(down).toMatchObject({ status: 200, body: { status: 'unavailable', times: [] } });
    expect(JSON.stringify(down.body)).not.toMatch(/google|503|upstream/i);
  });

  it('sends the invitation to an address given after the booking, once, and keeps it on the appointment (3 Dec QA)', async () => {
    const { ws } = await bookable('tl-invite');
    const callId = `call_${randomUUID()}`;
    // Booked the way the model is told to for a caller with no address yet: an empty email.
    expect((await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '09:30', name: 'Dana Lee', email: '', notes: 'Cleaning' }, { callId }))).body.status).toBe('confirmed');
    expect(google.inserts[0]!.sendUpdates).toBe('none');
    const [booked] = await rows(ws);

    const sent = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'Dana@Example.test' }, { callId, turns: DANA }));
    expect(sent).toMatchObject({ status: 200, body: { status: 'sent' } });
    expect(sent.body.say).toMatch(/on its way/);
    expect(sent.body.say).not.toMatch(/dana@example\.test/i);
    expect(google.invites).toMatchObject([{ calendarId: BOOKINGS, eventId: eventIdFor(booked!.id), sendUpdates: 'all', body: { attendees: [{ email: 'dana@example.test' }] } }]);
    // The guest reads these notes too: what it is for and their own number, nothing written for the business alone.
    expect(google.invites[0]!.body.description).toBe('Cleaning\nPhone: +14165550188\nBooked by phone.');
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed', callerEmail: 'dana@example.test', startsAt: at(MONDAY, '09:30') }]);

    // The platform's retry, or the model asking again: the calendar is not asked twice.
    expect((await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana@example.test' }, { callId, turns: DANA }))).body.status).toBe('sent');
    expect(google.invites).toHaveLength(1);
    // A corrected address takes the place of the first one.
    expect((await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana.lee@example.test' }, { callId, turns: agreed('d a n a dot l e e at example dot test') }))).body.status).toBe('sent');
    expect(google.invites[1]!.body.attendees).toEqual([{ email: 'dana.lee@example.test' }]);
    expect(await rows(ws)).toMatchObject([{ callerEmail: 'dana.lee@example.test' }]);
    expect(google.inserts).toHaveLength(1);
  });

  it('says the invitation was not sent when it was not, in words of ours, and invites nobody', async () => {
    const { ws } = await bookable('tl-invite-no');
    const callId = `call_${randomUUID()}`;
    // Nothing booked on this call yet.
    const early = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana@example.test' }, { callId, turns: DANA }));
    expect(early).toMatchObject({ status: 200, body: { status: 'not_sent' } });
    expect(early.body.say).toMatch(/Book the appointment first/);
    // 4 Dec QA: told only "book first", the agent asked again for a phone number it had given up on.
    expect(early.body.say).toMatch(/Never tell the caller an invitation was sent or is being sent/);
    expect(early.body.say).toMatch(/call book_appointment now, in this turn, with this email address/);
    expect(early.body.say).toMatch(/do not ask again for anything you already asked for: a phone number you stopped asking for is passed empty/);
    // Same call, one step earlier: nothing booked and the address not said back yet. The answer is the read-back, then the booking.
    const unsaidEarly = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana@example.test' }, { callId, turns: [{ role: 'user', content: 'D a n a at example dot test.' }] }));
    expect(unsaidEarly).toMatchObject({ status: 200, body: { status: 'confirm_first', spoken_email: 'd a n a at example dot test' } });
    expect(unsaidEarly.body.say).toMatch(/no appointment is booked on this call yet/);
    expect(unsaidEarly.body.say).toMatch(/call book_appointment with that address, not send_invitation/);
    const refusedEarly = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana@example.test' }, { callId, turns: agreed('d a n a at example dot test', 'No.') }));
    expect(refusedEarly.body.status).toBe('confirm_first');
    expect(refusedEarly.body.say).toMatch(/said that address is not right/);
    expect(refusedEarly.body.say).toMatch(/call book_appointment with that address, not send_invitation/);
    expect(google.invites).toHaveLength(0);

    expect((await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '10:00', name: 'Dana Lee', email: '' }, { callId }))).body.status).toBe('confirmed');
    const incomplete = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana at example' }, { callId }));
    expect(incomplete.body.status).toBe('not_sent');
    expect(incomplete.body.say).toMatch(/not a complete address/);

    // Another call's address never lands on this call's appointment.
    expect((await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana@example.test' }, { callId: `call_${randomUUID()}`, turns: DANA }))).body.status).toBe('not_sent');

    google.down.add('eventPatch');
    const down = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana@example.test' }, { callId, turns: DANA }));
    expect(down).toMatchObject({ status: 200, body: { status: 'not_sent' } });
    expect(down.body.say).toMatch(/still booked/);
    expect(down.body.say).toMatch(/the team will send it/);
    expect(JSON.stringify(down.body)).not.toMatch(/google|503|upstream|calendar_/i);
    google.down.delete('eventPatch');

    // The business deleted the event: there is nothing to invite anyone to.
    const [booked] = await rows(ws);
    google.removeEvent(BOOKINGS, eventIdFor(booked!.id));
    expect((await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana@example.test' }, { callId, turns: DANA }))).body.status).toBe('not_sent');
    expect(google.invites).toHaveLength(0);
    expect(await rows(ws)).toMatchObject([{ callerEmail: null }]);
  });

  it('sends nothing to an address the agent has not said back, or the caller said no to (3 Dec QA: skys411@gmail.com)', async () => {
    const { ws } = await bookable('tl-invite-gate');
    const callId = `call_${randomUUID()}`;
    expect((await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '09:30', name: 'Ria', email: '' }, { callId }))).body.status).toBe('confirmed');

    // The staging call: another address was said back, the caller said no and gave this one, and it was sent with nothing said back.
    const heard = [
      { role: 'agent' as const, content: 'Your email address is S k y T e s t at g m a i l dot com, is that right?' },
      { role: 'user' as const, content: "No. No. It's sky s four one one at g mail dot com." },
      { role: 'agent' as const, content: 'Sending the invitation to the email address provided.' },
    ];
    const unsaid = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'skys411@gmail.com' }, { callId, turns: heard }));
    expect(unsaid).toMatchObject({ status: 200, body: { status: 'confirm_first', spoken_email: 's k y s 4 1 1 at gmail dot com' } });
    expect(unsaid.body.say).toMatch(/Nothing was sent yet/);
    expect(unsaid.body.say).toMatch(/s k y s 4 1 1 at gmail dot com/);

    // Said back, and turned down: still nothing.
    const refused = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'skys411@gmail.com' }, { callId, turns: agreed('s k y s 4 1 1 at gmail dot com', 'No, that is wrong.') }));
    expect(refused.body.status).toBe('confirm_first');
    expect(refused.body.say).toMatch(/said that address is not right/);
    // Asked and sent in one breath, before the caller answered.
    const early = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'skytest411@gmail.com' }, { callId, turns: [{ role: 'agent', content: 'Your email address is s k y t e s t 4 1 1 at gmail dot com, is that right?' }] }));
    expect(early.body.status).toBe('confirm_first');
    expect(google.invites).toHaveLength(0);
    expect(await rows(ws)).toMatchObject([{ callerEmail: null }]);

    // The corrected address, said back with its digits as words and agreed to, is the one invited.
    const sent = await post('send_invitation', envelope(ws, 'send_invitation', { email: 'skytest411@gmail.com' }, { callId, turns: [...heard, ...agreed('sky test four one one at g mail dot com')] }));
    expect(sent.body.status).toBe('sent');
    expect(google.invites).toMatchObject([{ body: { attendees: [{ email: 'skytest411@gmail.com' }] } }]);
  });

  it('keeps a dictated phone number only when it is a whole number (3 Dec QA: "Phone: 4512")', async () => {
    const { ws } = await bookable('tl-phone');
    // A browser call has no caller number: the fragment is dropped and nothing takes its place.
    const web = envelope(ws, 'book_appointment', { date: MONDAY, time: '09:30', name: 'Priya Sharma', email: '', phone: '4512' }, { callerNumber: '' });
    expect((await post('book_appointment', web)).body.status).toBe('confirmed');
    // On a phone call the line the caller is on is kept instead.
    expect((await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '10:30', name: 'Priya Sharma', email: '', phone: '4 5' }, { callerNumber: '+14165550188' }))).body.status).toBe('confirmed');
    // A whole number said without its country code is read in the business's country.
    expect((await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '11:30', name: 'Priya Sharma', email: '', phone: '4 1 6 5 5 5 0 1 2 3' }, { callerNumber: '' }))).body.status).toBe('confirmed');
    expect((await rows(ws)).map((row) => row.callerPhone)).toEqual([null, '+14165550188', '+14165550123']);
    expect(google.inserts.map((insert) => insert.body.description)).toEqual(['Booked by phone.', 'Phone: +14165550188\nBooked by phone.', 'Phone: +14165550123\nBooked by phone.']);
  });

  it('refuses a request whose signature does not verify, and does nothing', async () => {
    const { ws } = await bookable('tl-sig');
    const gateway = h.retell as unknown as { verifyWebhookSignature: () => Promise<boolean> };
    const original = gateway.verifyWebhookSignature;
    gateway.verifyWebhookSignature = () => Promise.resolve(false);
    try {
      const res = await post('book_appointment', envelope(ws, 'book_appointment', { date: MONDAY, time: '09:00', name: 'Dana Lee' }));
      expect(res.status).toBe(401);
      expect((await post('check_availability', envelope(ws, 'check_availability', { date: MONDAY }))).status).toBe(401);
      expect((await post('send_invitation', envelope(ws, 'send_invitation', { email: 'dana@example.test' }))).status).toBe(401);
    } finally {
      gateway.verifyWebhookSignature = original;
    }
    expect(await rows(ws)).toHaveLength(0);
    expect(google.inserts).toHaveLength(0);
  });
});

/*
 * ADR 0050, after the call: the `booking-follow-up` job. The email sender is the log sender
 * here, so an email is read as its outbox row.
 */
describe('the follow-up after a call', () => {
  const followUp = () => app.get(BookingFollowUpService);
  const endedCall = async (ws: TestWorkspace, over: { transcript?: string[]; agentId?: string; agentVersion?: number; isTest?: boolean } = {}) => {
    const id = `call_${randomUUID().replace(/-/g, '')}`;
    await adminDb.call.create({
      data: {
        id,
        tenantId: ws.workspaceId,
        channel: 'phone',
        status: 'ended',
        startedAt: new Date(Date.now() - 120_000),
        endedAt: new Date(Date.now() - 60_000),
        durationS: 60,
        creditsCharged: 1,
        isTest: over.isTest ?? false,
        agentId: over.agentId ?? null,
        agentVersion: over.agentVersion ?? null,
        transcriptJson: (over.transcript ?? ['Thanks for calling.']).map((content) => ({ role: 'agent', content })),
      },
    });
    return id;
  };
  /** These calls are created already ended; a booking the caller heard confirmed was settled before the end. */
  const hangUp = (callId: string) => adminDb.call.update({ where: { id: callId }, data: { endedAt: new Date() } });
  const emails = (ws: TestWorkspace) => adminDb.notification.findMany({ where: { tenantId: ws.workspaceId, kind: 'booking_follow_up' } });
  const bodyOf = (row: { payloadJson: unknown }) => (row.payloadJson as { text: string }).text;
  const detail = async (ws: TestWorkspace, callId: string) => (await call('GET', `/calls/${callId}`, await auth(ws.sub, ws.workspaceId))).body as { booking: { mismatch: boolean; attempts: { status: string; failure_reason: string | null }[] } | null };

  it('emails the business once about a booking that failed, however often the job runs', async () => {
    const { ws } = await bookable('fu-failed');
    const callId = await endedCall(ws);
    google.addByHand(BOOKINGS, iso(MONDAY, '09:00'), iso(MONDAY, '09:30'));
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { callId, phone: '+14165550188' }))).toMatchObject({ status: 'not_confirmed', reason: 'slot_taken' });

    expect(await followUp().run(callId)).toMatchObject({ outcome: 'followed_up', emails: 1, falseClaim: false });
    expect(await followUp().run(callId)).toMatchObject({ outcome: 'followed_up', emails: 0 });
    const sent = await emails(ws);
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0]!)).toContain(`Dana Lee, +14165550188: ${MONDAY} at 09:00 (the time was no longer free)`);
    expect((await detail(ws, callId)).booking).toMatchObject({ mismatch: false, attempts: [{ status: 'failed', failure_reason: 'slot_taken' }] });
  });

  it('writes off an attempt the calendar never got, and emails about it', async () => {
    const { ws } = await bookable('fu-timeout');
    const callId = await endedCall(ws);
    google.down.add('insert');
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { callId }))).toMatchObject({ status: 'not_confirmed', reason: 'calendar_unavailable' });
    google.down.clear();
    await ageOpenAttempts(ws);

    expect(await followUp().run(callId)).toMatchObject({ outcome: 'followed_up', emails: 1 });
    expect(await rows(ws)).toMatchObject([{ status: 'failed', failureReason: 'abandoned' }]);
    expect(bodyOf((await emails(ws))[0]!)).toMatch(/was not booked/);
  });

  it('tells the business an appointment is in the calendar when its answer came too late for the call', async () => {
    const { ws } = await bookable('fu-late');
    const callId = await endedCall(ws);
    google.down.add('insertAnswerLost');
    expect(await bookings.book(request(ws, at(MONDAY, '09:00'), { callId }))).toMatchObject({ status: 'not_confirmed', reason: 'calendar_unavailable' });
    google.down.clear();

    expect(await followUp().run(callId)).toMatchObject({ outcome: 'followed_up', emails: 1, falseClaim: false });
    expect(await rows(ws)).toMatchObject([{ status: 'confirmed' }]);
    const [email] = await emails(ws);
    expect(email!.subject).toMatch(/booked after the call/);
    expect(bodyOf(email!)).toMatch(/is in your calendar, but the caller was told it was not confirmed/);
  });

  it('still says so when the booking was found in the calendar by an earlier run that sent nothing', async () => {
    const { ws } = await bookable('fu-late-retry');
    const callId = await endedCall(ws);
    google.down.add('insertAnswerLost');
    expect((await bookings.book(request(ws, at(MONDAY, '09:00'), { callId }))).status).toBe('not_confirmed');
    google.down.clear();
    // The first run settled the row and died before its email.
    expect(await bookings.settleCall(ws.workspaceId, callId)).toMatchObject({ late: [expect.any(String)] });

    expect(await followUp().run(callId)).toMatchObject({ outcome: 'followed_up', emails: 1 });
    expect((await emails(ws))[0]!.subject).toMatch(/booked after the call/);
  });

  it('settles a test call and emails nobody about it', async () => {
    const { ws } = await bookable('fu-test');
    const callerEmails = () => adminDb.notification.findMany({ where: { tenantId: ws.workspaceId, kind: 'booking_follow_up_caller' } });
    const callId = await endedCall(ws, { isTest: true });
    google.addByHand(BOOKINGS, iso(MONDAY, '09:00'), iso(MONDAY, '09:30'));
    expect((await bookings.book({ ...request(ws, at(MONDAY, '09:00'), { callId, email: 'tester@example.test' }), source: 'test' })).status).toBe('not_confirmed');
    google.down.add('insert');
    expect((await bookings.book({ ...request(ws, at(MONDAY, '10:00'), { callId }), source: 'test' })).status).toBe('not_confirmed');
    google.down.clear();
    await ageOpenAttempts(ws);

    expect(await followUp().run(callId)).toEqual({ outcome: 'test_call', callId, falseClaim: false });
    expect((await rows(ws)).map((row) => `${row.status}:${row.failureReason}`).sort()).toEqual(['failed:abandoned', 'failed:slot_taken']);
    expect(await emails(ws)).toHaveLength(0);
    expect(await callerEmails()).toHaveLength(0);
  });

  it('also writes to the caller who gave an address, once, and not when the booking reached the calendar late', async () => {
    const { ws } = await bookable('fu-caller');
    const callerEmails = () => adminDb.notification.findMany({ where: { tenantId: ws.workspaceId, kind: 'booking_follow_up_caller' } });
    const callId = await endedCall(ws);
    google.addByHand(BOOKINGS, iso(MONDAY, '09:00'), iso(MONDAY, '09:30'));
    expect((await bookings.book(request(ws, at(MONDAY, '09:00'), { callId, email: 'dana@example.test' }))).status).toBe('not_confirmed');

    expect(await followUp().run(callId)).toMatchObject({ outcome: 'followed_up', emails: 1, callerEmailed: true });
    expect(await followUp().run(callId)).toMatchObject({ emails: 0, callerEmailed: false });
    const sent = await callerEmails();
    expect(sent).toMatchObject([{ recipient: 'dana@example.test', userId: null, subject: expect.stringContaining('is not confirmed yet') }]);
    expect(bodyOf(sent[0]!)).toContain('will contact you to confirm a time');
    expect(await emails(ws)).toHaveLength(1);

    // The calendar's own invitation already reached this caller: nothing more from us.
    const late = await endedCall(ws);
    google.down.add('insertAnswerLost');
    expect((await bookings.book(request(ws, at(MONDAY, '10:00'), { callId: late, email: 'lee@example.test' }))).status).toBe('not_confirmed');
    google.down.clear();
    expect(await followUp().run(late)).toMatchObject({ outcome: 'followed_up', callerEmailed: false });
    expect(await callerEmails()).toHaveLength(1);
  });

  it('sends nothing for a call that ended with its appointment confirmed', async () => {
    const { ws } = await bookable('fu-ok');
    const callId = await endedCall(ws, { transcript: ['Your appointment is confirmed for Monday at 9.'] });
    google.addByHand(BOOKINGS, iso(MONDAY, '09:00'), iso(MONDAY, '09:30'));
    expect((await bookings.book(request(ws, at(MONDAY, '09:00'), { callId }))).status).toBe('not_confirmed');
    expect((await bookings.book(request(ws, at(MONDAY, '10:00'), { callId }))).status).toBe('confirmed');
    await hangUp(callId);

    expect(await followUp().run(callId)).toEqual({ outcome: 'nothing_to_follow_up', callId });
    expect(await emails(ws)).toHaveLength(0);
    expect((await detail(ws, callId)).booking).toMatchObject({ mismatch: false, attempts: [{ status: 'failed' }, { status: 'confirmed' }] });
  });

  it('flags a call where the agent said "booked" and no booking was made', async () => {
    const { ws } = await bookable('fu-claim');
    const agent = await adminDb.agent.create({ data: { tenantId: ws.workspaceId, name: 'Sophie' } });
    await adminDb.agentVersion.create({ data: { agentId: agent.id, versionNo: 1, source: 'manual', briefJson: {}, settingsJson: { booking_enabled: true } } });
    const callId = await endedCall(ws, { agentId: agent.id, agentVersion: 1, transcript: ['Let me book that.', "You're booked for Monday at 9 AM."] });

    expect(await followUp().run(callId)).toMatchObject({ outcome: 'followed_up', emails: 1, falseClaim: true });
    expect((await adminDb.call.findUniqueOrThrow({ where: { id: callId } })).bookingMismatchAt).toBeInstanceOf(Date);
    expect((await detail(ws, callId)).booking).toEqual({ attempts: [], mismatch: true });
    expect(bodyOf((await emails(ws))[0]!)).toMatch(/said an appointment was booked, and no appointment was made/);

    // The same words with "not" are no claim.
    const honest = await endedCall(ws, { agentId: agent.id, agentVersion: 1, transcript: ['The appointment is not confirmed yet. The team will follow up.'] });
    expect(await followUp().run(honest)).toEqual({ outcome: 'nothing_to_follow_up', callId: honest });
    expect((await detail(ws, honest)).booking).toBeNull();
  });

  it('leaves alone a call on an agent without booking, a call still in progress and a call it does not know', async () => {
    const { ws } = await bookable('fu-skip');
    const plain = await endedCall(ws, { transcript: ['Your table is booked.'] });
    expect(await followUp().run(plain)).toEqual({ outcome: 'skipped', reason: 'no_booking' });
    const live = await endedCall(ws);
    await adminDb.call.update({ where: { id: live }, data: { status: 'in_progress' } });
    expect(await followUp().run(live)).toEqual({ outcome: 'skipped', reason: 'not_ended' });
    expect(await followUp().run('call_unknown')).toEqual({ outcome: 'skipped', reason: 'no_call' });
    expect(await emails(ws)).toHaveLength(0);
    expect((await adminDb.call.findUniqueOrThrow({ where: { id: plain } })).bookingMismatchAt).toBeNull();
  });
});

describe('the appointments list', () => {
  type Item = { id: string; status: string; starts_at: string; caller_name: string; caller_phone: string | null; failure_reason: string | null; call_id: string | null };
  const list = async (ws: TestWorkspace, query = '') => (await call('GET', `/booking/appointments${query}`, await auth(ws.sub, ws.workspaceId))) as { status: number; body: { items: Item[]; next_cursor: string | null; code?: string } };

  it('shows upcoming appointments soonest first, and every attempt with its reason on request', async () => {
    const { ws } = await bookable('ap-list');
    const callId = `call_${randomUUID().replace(/-/g, '')}`;
    await adminDb.call.create({ data: { id: callId, tenantId: ws.workspaceId, channel: 'phone', status: 'ended', startedAt: new Date(), endedAt: new Date(), durationS: 60, creditsCharged: 1 } });
    google.addByHand(BOOKINGS, iso(MONDAY, '09:00'), iso(MONDAY, '09:30'));
    expect((await bookings.book(request(ws, at(MONDAY, '09:00'), { callId, name: 'Taken Time' }))).status).toBe('not_confirmed');
    expect((await bookings.book(request(ws, at(MONDAY, '11:00'), { callId, name: 'Later Caller', phone: '+14165550188' }))).status).toBe('confirmed');
    expect((await bookings.book(request(ws, at(MONDAY, '10:00'), { name: 'Earlier Caller' }))).status).toBe('confirmed');

    const upcoming = await list(ws);
    expect(upcoming.status).toBe(200);
    expect(upcoming.body.items.map((a) => [a.caller_name, a.status])).toEqual([['Earlier Caller', 'confirmed'], ['Later Caller', 'confirmed']]);
    // Only a call the workspace has on record can be opened.
    expect(upcoming.body.items.map((a) => a.call_id)).toEqual([null, callId]);
    expect(upcoming.body.items[1]).toMatchObject({ caller_phone: '+14165550188', failure_reason: null });

    const all = await list(ws, '?view=all');
    expect(all.body.items.map((a) => a.caller_name)).toEqual(['Earlier Caller', 'Later Caller', 'Taken Time']);
    expect(all.body.items[2]).toMatchObject({ status: 'failed', failure_reason: 'slot_taken', call_id: callId });
  });

  it('pages, leaves out what has ended, and keeps workspaces apart', async () => {
    const { ws } = await bookable('ap-page');
    for (const time of ['09:00', '09:30', '10:00']) expect((await bookings.book(request(ws, at(MONDAY, time)))).status).toBe('confirmed');
    const first = await list(ws, '?limit=2');
    expect(first.body.items).toHaveLength(2);
    const second = await list(ws, `?limit=2&cursor=${encodeURIComponent(first.body.next_cursor!)}`);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.next_cursor).toBeNull();
    expect(new Set([...first.body.items, ...second.body.items].map((a) => a.id)).size).toBe(3);

    await adminDb.booking.updateMany({ where: { tenantId: ws.workspaceId }, data: { startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 3_600_000) } }).catch(() => undefined);
    const other = await createWorkspace('ap-other');
    expect((await list(other, '?view=all')).body.items).toEqual([]);
    expect((await list(ws, '?view=bogus')).status).toBe(422);
  });
});

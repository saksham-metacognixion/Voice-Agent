import { z } from 'zod';
import { isoDateTime } from './common.js';

/*
 * The business's own calendar, connected so the agent can book into it (ADR 0051).
 * One connection per workspace, one calendar chosen on it.
 */

export const calendarProvider = z.enum(['google']);
export type CalendarProvider = z.infer<typeof calendarProvider>;

/**
 * `needs_reconnect`: the provider refused our stored grant (access removed in the account,
 * a password change, or the 7-day expiry of an app still in testing). Nothing can be read
 * or booked until the owner connects again.
 */
export const calendarConnectionStatus = z.enum(['active', 'needs_reconnect']);
export type CalendarConnectionStatus = z.infer<typeof calendarConnectionStatus>;

/**
 * What we ask Google for, and all of it is needed: free/busy to find open times, events on
 * calendars the account owns to create the booking, the calendar list to choose one.
 * A consent that leaves one out is refused whole (`scopes_missing`).
 */
export const GOOGLE_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
] as const;

/** The scopes of `required` that `granted` (Google's space-separated answer) lacks. */
export function missingScopes(granted: string | readonly string[] | null | undefined, required: readonly string[] = GOOGLE_CALENDAR_SCOPES): string[] {
  const have = new Set(typeof granted === 'string' ? granted.split(/\s+/).filter(Boolean) : (granted ?? []));
  return required.filter((scope) => !have.has(scope));
}

/** A calendar the booking can go into. */
export const calendarChoice = z.object({
  id: z.string(),
  name: z.string(),
  /** IANA zone as the provider reports it; null when it reports none. */
  timezone: z.string().nullable(),
});
export type CalendarChoice = z.infer<typeof calendarChoice>;

export const calendarConnection = z.object({
  provider: calendarProvider,
  /** The connected account, for "Connected as …". Null when the provider did not say. */
  account_email: z.string().nullable(),
  status: calendarConnectionStatus,
  /** Null until one is chosen; booking needs it. */
  calendar: calendarChoice.nullable(),
  connected_at: isoDateTime,
  /** The member who connected it; null once they have left the workspace. */
  connected_by: z.string().nullable(),
});
export type CalendarConnection = z.infer<typeof calendarConnection>;

/** GET /calendar. */
export const calendarOverview = z.object({
  /** False when this environment has no Google client: the connect button is not offered. */
  available: z.boolean(),
  connection: calendarConnection.nullable(),
});
export type CalendarOverview = z.infer<typeof calendarOverview>;

/** POST /calendar/google/connect: where to send the browser. */
export const calendarConnectResponse = z.object({ url: z.string().url() });
export type CalendarConnectResponse = z.infer<typeof calendarConnectResponse>;

export const calendarListItem = calendarChoice.extend({
  /** The account's own main calendar. */
  primary: z.boolean(),
  selected: z.boolean(),
});
export type CalendarListItem = z.infer<typeof calendarListItem>;

/** GET /calendar/google/calendars: the calendars the connected account owns. */
export const calendarListResponse = z.object({ items: z.array(calendarListItem) });
export type CalendarListResponse = z.infer<typeof calendarListResponse>;

/** PUT /calendar/google/calendar. */
export const selectCalendarRequest = z.object({ calendar_id: z.string().trim().min(1).max(1024) });
export type SelectCalendarRequest = z.infer<typeof selectCalendarRequest>;

/** DELETE /calendar/google. `revoked` is false when Google could not be told; our copy is gone either way. */
export const calendarDisconnectResponse = z.object({ disconnected: z.literal(true), revoked: z.boolean() });
export type CalendarDisconnectResponse = z.infer<typeof calendarDisconnectResponse>;

/**
 * How the browser comes back from Google: `/app/settings/?tab=calendar&google=<outcome>`.
 * `denied` = the person pressed Cancel; `scopes_missing` = they unticked a permission;
 * `expired` = the link was older than ten minutes or already used.
 */
export const calendarReturnOutcome = z.enum(['connected', 'denied', 'scopes_missing', 'expired', 'failed']);
export type CalendarReturnOutcome = z.infer<typeof calendarReturnOutcome>;

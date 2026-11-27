import { calendarReturnOutcome, type CalendarListItem, type CalendarOverview, type CalendarReturnOutcome } from '@portal/schemas';

/**
 * What the Settings → Calendar tab shows (ADR 0051). Pure, so each state is tested
 * without rendering:
 *
 * - `unavailable`: this environment has no Google client; nothing to offer.
 * - `not_connected`: the connect button (owner/admin).
 * - `needs_reconnect`: Google stopped accepting our access; only "Connect again" helps.
 * - `choose`: connected, no calendar chosen yet.
 * - `ready`: connected with a calendar chosen.
 */
export type CalendarTabState = 'unavailable' | 'not_connected' | 'needs_reconnect' | 'choose' | 'ready';

export function calendarTabState(overview: CalendarOverview): CalendarTabState {
  // A connection already stored is shown even where the client is missing, so it can be disconnected.
  if (!overview.connection) return overview.available ? 'not_connected' : 'unavailable';
  if (overview.connection.status === 'needs_reconnect') return 'needs_reconnect';
  return overview.connection.calendar ? 'ready' : 'choose';
}

/**
 * The `google=` value the API's redirect puts on `/app/settings/?tab=calendar`. Anything
 * else (absent, typed by hand) is null, so no message is invented for it.
 */
export function calendarReturn(param: string | null): CalendarReturnOutcome | null {
  const parsed = calendarReturnOutcome.safeParse(param);
  return parsed.success ? parsed.data : null;
}

/**
 * The calendar the radio group starts on: the chosen one, else the account's main calendar,
 * else the first. Null for an empty list.
 */
export function initialCalendarChoice(items: readonly CalendarListItem[]): string | null {
  return (items.find((c) => c.selected) ?? items.find((c) => c.primary) ?? items[0])?.id ?? null;
}

/** Main calendar first, then by name, so the list reads the same on every load. */
export function sortCalendars(items: readonly CalendarListItem[]): CalendarListItem[] {
  return [...items].sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
}

/** Where a person removes an app's access to their Google account themselves. */
export const GOOGLE_ACCOUNT_CONNECTIONS_URL = 'https://myaccount.google.com/connections';

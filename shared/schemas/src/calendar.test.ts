import { describe, expect, it } from 'vitest';
import { GOOGLE_CALENDAR_SCOPES, missingScopes, selectCalendarRequest } from './calendar.js';

describe('missingScopes', () => {
  it('is empty when every permission was granted, in any order, with extras', () => {
    expect(missingScopes([...GOOGLE_CALENDAR_SCOPES].reverse().join(' '))).toEqual([]);
    expect(missingScopes(`openid ${GOOGLE_CALENDAR_SCOPES.join('  ')}`)).toEqual([]);
    expect(missingScopes([...GOOGLE_CALENDAR_SCOPES])).toEqual([]);
  });

  it('names what a partial consent left out', () => {
    expect(missingScopes(GOOGLE_CALENDAR_SCOPES.slice(0, 2).join(' '))).toEqual([GOOGLE_CALENDAR_SCOPES[2]]);
    expect(missingScopes('')).toEqual([...GOOGLE_CALENDAR_SCOPES]);
    expect(missingScopes(null)).toEqual([...GOOGLE_CALENDAR_SCOPES]);
  });

  it('does not take the broad events scope for the one we ask for', () => {
    const granted = ['https://www.googleapis.com/auth/calendar.events', GOOGLE_CALENDAR_SCOPES[0], GOOGLE_CALENDAR_SCOPES[2]].join(' ');
    expect(missingScopes(granted)).toEqual(['https://www.googleapis.com/auth/calendar.events.owned']);
  });
});

describe('selectCalendarRequest', () => {
  it('trims and refuses an empty id', () => {
    expect(selectCalendarRequest.parse({ calendar_id: ' a@b.c ' })).toEqual({ calendar_id: 'a@b.c' });
    expect(selectCalendarRequest.safeParse({ calendar_id: '  ' }).success).toBe(false);
    expect(selectCalendarRequest.safeParse({}).success).toBe(false);
  });
});

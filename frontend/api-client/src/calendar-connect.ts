import { calendarConnectResponse } from '@portal/schemas';
import type { ApiClient } from './client';

/**
 * `POST /calendar/google/connect` (ADR 0051), left out of the generated client
 * (`client: false`) because it is the one request sent with credentials: the answer sets
 * a cookie on the API's origin, and Google's redirect back is refused without it. A plain
 * fetch would drop that cookie and every connection would end as "expired".
 */
export function startGoogleCalendarConnect(api: ApiClient) {
  return api.post('/calendar/google/connect', {}, calendarConnectResponse, { credentials: 'include' });
}

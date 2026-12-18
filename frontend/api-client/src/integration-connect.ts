import { integrationConnectResponse } from '@portal/schemas';
import type { ApiClient } from './client';

/**
 * `POST /integrations/hubspot/connect` (ADR 0055), left out of the generated client
 * (`client: false`) for the reason `startGoogleCalendarConnect` is: the answer sets a cookie
 * on the API's origin, and HubSpot's redirect back is refused without it.
 */
export function startHubSpotConnect(api: ApiClient) {
  return api.post('/integrations/hubspot/connect', {}, integrationConnectResponse, { credentials: 'include' });
}

/** The same for Zoho CRM: its callback is refused without the cookie this answer sets. */
export function startZohoConnect(api: ApiClient) {
  return api.post('/integrations/zoho/connect', {}, integrationConnectResponse, { credentials: 'include' });
}

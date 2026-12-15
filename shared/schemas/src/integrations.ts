import { z } from 'zod';
import { isoDateTime } from './common.js';

/*
 * The integrations catalogue: a fixed list of automations a workspace switches on in the portal
 * (Settings → Integrations). The catalogue is rows (`integration_automations`); a workspace's
 * choice is a `workspace_automations` row. One runs while its app is connected (HubSpot, ADR
 * 0055); for an app with no connector yet a switched-on automation reads `not_running`.
 */

export const INTEGRATION_EVENTS = ['lead.created', 'lead.stage_changed', 'call.completed', 'call.missed'] as const;
export const integrationEvent = z.enum(INTEGRATION_EVENTS);
export type IntegrationEvent = z.infer<typeof integrationEvent>;

/** The feature flag that opens integrations to a workspace that does not use Leads. */
export const INTEGRATIONS_FLAG = 'integrations';

export type IntegrationGate = 'ok' | 'integrations_off' | 'leads_off';

/**
 * Whether a workspace's flags allow an automation on an event. A call event needs integrations
 * switched on, which the Leads flag also does. A lead event needs Leads itself. The plan is a
 * separate question.
 */
export function integrationGate(event: IntegrationEvent, flags: Record<string, boolean> | undefined): IntegrationGate {
  const leads = flags?.leads === true;
  if (event.startsWith('lead.')) return leads ? 'ok' : 'leads_off';
  return leads || flags?.[INTEGRATIONS_FLAG] === true ? 'ok' : 'integrations_off';
}

export const automationId = z.string().regex(/^[a-z0-9_]{3,60}$/);

/** A catalogue row as the seed writes it. */
export const catalogueAutomation = z.object({
  id: automationId,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(240),
  event: integrationEvent,
  app_name: z.string().trim().min(1).max(60),
  position: z.number().int().min(0),
});
export type CatalogueAutomation = z.infer<typeof catalogueAutomation>;

export const AUTOMATION_STATUSES = ['off', 'not_running', 'running', 'needs_reconnect', 'failing'] as const;
export const automationStatus = z.enum(AUTOMATION_STATUSES);
export type AutomationStatus = z.infer<typeof automationStatus>;

export interface AutomationFacts {
  enabled: boolean;
  /** The state of the app's connection in this workspace; null when the app is not connected (or cannot be). */
  connection: 'active' | 'needs_reconnect' | null;
  /** The newest send that settled as sent or failed, in the last day. */
  lastOutcome?: 'sent' | 'failed' | null;
}

/**
 * What a workspace's switch means right now. On without a working connection sends nothing
 * (`not_running`, or `needs_reconnect` when the other product refused our access); `failing`
 * is a connection that works whose newest send did not.
 */
export function automationStatusOf(facts: AutomationFacts): AutomationStatus {
  if (!facts.enabled) return 'off';
  if (facts.connection === null) return 'not_running';
  if (facts.connection === 'needs_reconnect') return 'needs_reconnect';
  return facts.lastOutcome === 'failed' ? 'failing' : 'running';
}

/** How an outbox row ended. `ambiguous`: several records matched the lead, so none was written. */
export const INTEGRATION_DELIVERY_STATUSES = ['pending', 'sent', 'skipped', 'ambiguous', 'failed'] as const;
export type IntegrationDeliveryStatus = (typeof INTEGRATION_DELIVERY_STATUSES)[number];

/** Sends of one automation over the last `AUTOMATION_RECENT_DAYS` days. */
export const automationRecent = z.object({
  sent: z.number().int().min(0),
  /** Leads that matched several records in the other app: nothing was written for them. */
  ambiguous: z.number().int().min(0),
  failed: z.number().int().min(0),
  /** Still to send (waiting for a retry, or for the app to be connected again). */
  pending: z.number().int().min(0),
});
export type AutomationRecent = z.infer<typeof automationRecent>;
export const AUTOMATION_RECENT_DAYS = 7;

/**
 * Why a send failed, as far as a customer can act on it. `rate_limit`: the other product's
 * request limit; `permission`: it refused our access to the record; `rejected`: it did not
 * accept the lead's details; `unreachable`: it did not answer in any of our tries;
 * `expired`: the send waited past its age limit (a long outage, or a late reconnect).
 */
export const DELIVERY_FAILURE_KINDS = ['rate_limit', 'permission', 'rejected', 'unreachable', 'expired'] as const;
export const deliveryFailureKind = z.enum(DELIVERY_FAILURE_KINDS);
export type DeliveryFailureKind = z.infer<typeof deliveryFailureKind>;

export interface DeliveryFailureFacts {
  /** How the row settled: `expired`, `gave_up`, `rejected_<status>`. */
  reason: string | null;
  /** The HTTP status of its last failed try; null when no answer came. */
  lastStatus: number | null;
  /** The other product's error category for that try. */
  lastError: string | null;
}

/** Null when the cause is not one of the kinds: the customer is told only that the send failed. */
export function deliveryFailureKindOf(facts: DeliveryFailureFacts): DeliveryFailureKind | null {
  if (facts.reason === 'expired') return 'expired';
  if (facts.lastStatus === 429) return 'rate_limit';
  if (facts.lastStatus === 403 || facts.lastError?.includes('MISSING_SCOPES')) return 'permission';
  if (facts.reason?.startsWith('rejected_')) return 'rejected';
  if (facts.reason === 'gave_up' && (facts.lastStatus === null || facts.lastStatus >= 500)) return 'unreachable';
  return null;
}

export const automationItem = z.object({
  id: automationId,
  name: z.string(),
  description: z.string(),
  event: integrationEvent,
  /** The other product's name ("HubSpot"). */
  app_name: z.string(),
  enabled: z.boolean(),
  status: automationStatus,
  recent: automationRecent,
  /** Why the newest send failed, while `status` is `failing`; null otherwise, and when the cause is none of the kinds. */
  last_failure: deliveryFailureKind.nullable(),
  /** When the switch was last moved in this workspace; null when it never was. */
  changed_at: isoDateTime.nullable(),
});
export type AutomationItem = z.infer<typeof automationItem>;

export const automationsResponse = z.object({
  items: z.array(automationItem),
  /** The plan switch `leadLimits.integrations` (Growth and above). */
  included_in_plan: z.boolean(),
  /** Whether a customer can connect the other app from the portal. False until a connector exists. */
  connect_available: z.boolean(),
});
export type AutomationsResponse = z.infer<typeof automationsResponse>;

export const setAutomationRequest = z.object({ enabled: z.boolean() });
export type SetAutomationRequest = z.infer<typeof setAutomationRequest>;

/*
 * Connections to other products (ADR 0055): one per workspace per product, made on that
 * product's own consent screen. What is sent over it is the workspace's switched-on automations.
 */

export const INTEGRATION_PROVIDERS = ['hubspot'] as const;
export const integrationProvider = z.enum(INTEGRATION_PROVIDERS);
export type IntegrationProvider = z.infer<typeof integrationProvider>;

/**
 * What we ask HubSpot for, and all of it is needed: contacts to find and write the contact
 * a lead matches, the contact schema to create our own properties once. A grant that lacks
 * one is refused whole (`scopes_missing`).
 */
export const HUBSPOT_SCOPES = ['oauth', 'crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.schemas.contacts.write'] as const;

/** `needs_reconnect`: the other product refused our stored grant; the owner connects again. */
export const integrationConnectionStatus = z.enum(['active', 'needs_reconnect']);
export type IntegrationConnectionStatus = z.infer<typeof integrationConnectionStatus>;

export const integrationConnection = z.object({
  status: integrationConnectionStatus,
  /** The connected account as the other product names it (a HubSpot account id). */
  account_id: z.string(),
  /** Its display name (a HubSpot account's domain). Null when the product did not say. */
  account_name: z.string().nullable(),
  /** The person who approved the connection there. Null when the product did not say. */
  account_email: z.string().nullable(),
  connected_at: isoDateTime,
  /** The member who connected it; null once they have left the workspace. */
  connected_by: z.string().nullable(),
});
export type IntegrationConnection = z.infer<typeof integrationConnection>;

export const integrationItem = z.object({
  provider: integrationProvider,
  /** False when this environment has no app for the product: Connect is not offered. */
  available: z.boolean(),
  connection: integrationConnection.nullable(),
});
export type IntegrationItem = z.infer<typeof integrationItem>;

/** GET /integrations. */
export const integrationsOverview = z.object({ items: z.array(integrationItem) });
export type IntegrationsOverview = z.infer<typeof integrationsOverview>;

/** POST /integrations/hubspot/connect: where to send the browser. */
export const integrationConnectResponse = z.object({ url: z.string().url() });
export type IntegrationConnectResponse = z.infer<typeof integrationConnectResponse>;

/** DELETE /integrations/hubspot. `revoked` is false when the product could not be told; our copy is gone either way. */
export const integrationDisconnectResponse = z.object({ disconnected: z.literal(true), revoked: z.boolean() });
export type IntegrationDisconnectResponse = z.infer<typeof integrationDisconnectResponse>;

/**
 * How the browser comes back: `/app/settings/?tab=integrations&app=hubspot&hubspot=<outcome>`.
 * `denied` = the person cancelled; `scopes_missing` = the grant lacks a permission;
 * `expired` = the link was older than ten minutes, already used, or opened in another browser.
 */
export const integrationReturnOutcome = z.enum(['connected', 'denied', 'scopes_missing', 'expired', 'failed']);
export type IntegrationReturnOutcome = z.infer<typeof integrationReturnOutcome>;

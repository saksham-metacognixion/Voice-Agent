import { z } from 'zod';
import { isoDateTime } from './common.js';

/*
 * The integrations catalogue: a fixed list of automations a workspace switches on in the portal
 * (Settings → Integrations). The catalogue is rows (`integration_automations`); a workspace's
 * choice is a `workspace_automations` row. One runs while its app is connected (HubSpot, ADR
 * 0055); for an app with no connector yet a switched-on automation reads `not_running`.
 */

export const INTEGRATION_EVENTS = ['lead.created', 'lead.stage_changed', 'lead.dnc_changed', 'call.completed', 'call.missed'] as const;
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

export const AUTOMATION_STATUSES = ['off', 'not_running', 'checking', 'running', 'needs_reconnect', 'failing'] as const;
export const automationStatus = z.enum(AUTOMATION_STATUSES);
export type AutomationStatus = z.infer<typeof automationStatus>;

export interface AutomationFacts {
  enabled: boolean;
  /** The state of the app's connection in this workspace; null when the app is not connected (or cannot be). */
  connection: 'active' | 'needs_reconnect' | null;
  /** The newest send that settled as sent or failed, in the last day. */
  lastOutcome?: 'sent' | 'failed' | null;
  /**
   * Whether the connection has been proved to work (`connectionCheckOf`). Left out, it is
   * taken as proved.
   */
  check?: ConnectionCheck;
}

/**
 * A connection is proved once a check of it passed or a lead arrived over it. `pending`: not
 * proved yet, and the check has not failed often enough to say so; `failed`: it has.
 */
export type ConnectionCheck = 'verified' | 'pending' | 'failed';
/** Failed checks of an unproved connection before its automations read `failing` instead of `checking`. */
export const CONNECTION_CHECK_FAILURES = 3;

export function connectionCheckOf(facts: { verifiedAt: Date | string | null; checkAttempts: number }): ConnectionCheck {
  if (facts.verifiedAt) return 'verified';
  return facts.checkAttempts >= CONNECTION_CHECK_FAILURES ? 'failed' : 'pending';
}

/**
 * What a workspace's switch means right now. On without a working connection sends nothing
 * (`not_running`, or `needs_reconnect` when the other product refused our access). It reads
 * `running` only once the connection is proved: until then `checking`, and `failing` when the
 * check keeps failing. `failing` is also a proved connection whose newest send did not go.
 */
export function automationStatusOf(facts: AutomationFacts): AutomationStatus {
  if (!facts.enabled) return 'off';
  if (facts.connection === null) return 'not_running';
  if (facts.connection === 'needs_reconnect') return 'needs_reconnect';
  if (facts.lastOutcome === 'failed') return 'failing';
  const check = facts.check ?? 'verified';
  if (check === 'verified') return 'running';
  return check === 'failed' ? 'failing' : 'checking';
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

/** The other product's word for a grant that lacks a permission: HubSpot's, or Zoho's (which answers 401 for it). */
const lacksScope = (error: string | null): boolean => error !== null && (error.includes('MISSING_SCOPES') || error.includes('OAUTH_SCOPE_MISMATCH'));

/** Null when the cause is not one of the kinds: the customer is told only that the send failed. */
export function deliveryFailureKindOf(facts: DeliveryFailureFacts): DeliveryFailureKind | null {
  if (facts.reason === 'expired') return 'expired';
  if (facts.lastStatus === 429) return 'rate_limit';
  if (facts.lastStatus === 403 || lacksScope(facts.lastError)) return 'permission';
  if (facts.reason?.startsWith('rejected_')) return 'rejected';
  if (facts.reason === 'gave_up' && (facts.lastStatus === null || facts.lastStatus >= 500)) return 'unreachable';
  return null;
}

/** Why a connection's check failed, in the kinds a send's failure uses. Null when it is none of them. */
export function checkFailureKindOf(facts: { lastStatus: number | null; lastError: string | null }): DeliveryFailureKind | null {
  if (facts.lastStatus === 429) return 'rate_limit';
  if (facts.lastStatus === 403 || lacksScope(facts.lastError)) return 'permission';
  if (facts.lastStatus === null || facts.lastStatus >= 500) return 'unreachable';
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
  /** Why the newest send (or the connection's check) failed, while `status` is `failing`; null otherwise, and when the cause is none of the kinds. */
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

/** How many sends that did not go through `GET /automations/failures` answers, newest first. */
export const AUTOMATION_FAILURES_MAX = 20;

/**
 * One send that did not reach the other app, over the last `AUTOMATION_RECENT_DAYS` days.
 * `ambiguous`: the lead matched several records there, so none was written.
 */
export const automationFailure = z.object({
  id: z.string().uuid(),
  automation_id: automationId,
  event: integrationEvent,
  status: z.enum(['failed', 'ambiguous']),
  /** Why it failed; null for `ambiguous`, and when the cause is none of the kinds. */
  kind: deliveryFailureKind.nullable(),
  /** The lead it was for; null once the lead is deleted or merged away. */
  lead: z.object({ id: z.string().uuid(), name: z.string().nullable(), phone: z.string().nullable() }).nullable(),
  /** How many times it was tried. */
  attempts: z.number().int().min(0),
  at: isoDateTime,
});
export type AutomationFailure = z.infer<typeof automationFailure>;

/** GET /automations/failures. */
export const automationFailuresResponse = z.object({
  items: z.array(automationFailure),
  /** True when there were more than `AUTOMATION_FAILURES_MAX` in the period. */
  more: z.boolean(),
});
export type AutomationFailuresResponse = z.infer<typeof automationFailuresResponse>;

export const setAutomationRequest = z.object({ enabled: z.boolean() });
export type SetAutomationRequest = z.infer<typeof setAutomationRequest>;

/*
 * Connections to other products (ADR 0055): one per workspace per product, made on that
 * product's own consent screen. What is sent over it is the workspace's switched-on automations.
 */

export const INTEGRATION_PROVIDERS = ['hubspot', 'zoho'] as const;
export const integrationProvider = z.enum(INTEGRATION_PROVIDERS);
export type IntegrationProvider = z.infer<typeof integrationProvider>;

/**
 * What we ask HubSpot for, and all of it is needed: contacts to find and write the contact
 * a lead matches, the contact schema to create our own properties once. A grant that lacks
 * one is refused whole (`scopes_missing`).
 */
export const HUBSPOT_SCOPES = ['oauth', 'crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.schemas.contacts.write', 'crm.lists.read'] as const;
/**
 * What reading the account's lists needs. Asked for since 17 Dec; an account connected before
 * then lacks it, keeps sending, and connects again before it can bring contacts in.
 */
export const HUBSPOT_IMPORT_SCOPE = 'crm.lists.read';

/**
 * What we ask Zoho CRM for: leads to find, create and update the lead an Oraly lead matches
 * (no delete), the Leads fields to create our own once, and the organisation to name the
 * connected account. Zoho's record search needs its own search permission beside the module's
 * read, and the views of the Leads module are read to bring one in (ADR 0056, inbound).
 * Zoho's consent is all or nothing.
 */
export const ZOHO_SCOPES = [
  'ZohoCRM.modules.leads.READ',
  'ZohoSearch.securesearch.READ',
  'ZohoCRM.modules.leads.CREATE',
  'ZohoCRM.modules.leads.UPDATE',
  'ZohoCRM.settings.fields.READ',
  'ZohoCRM.settings.fields.CREATE',
  'ZohoCRM.settings.custom_views.READ',
  'ZohoCRM.org.READ',
] as const;
/** What lets us read the views of the Leads module, to bring one in. Granted with the rest since 18 Dec 2026. */
export const ZOHO_IMPORT_SCOPE = 'ZohoCRM.settings.custom_views.READ';

/** `needs_reconnect`: the other product refused our stored grant; the owner connects again. */
export const integrationConnectionStatus = z.enum(['active', 'needs_reconnect']);
export type IntegrationConnectionStatus = z.infer<typeof integrationConnectionStatus>;

export const integrationConnection = z.object({
  status: integrationConnectionStatus,
  /** The connected account as the other product names it (a HubSpot account id, a Zoho organisation id). */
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
 * Leads from before the connection, sent on request (ADR 0055 addendum). A lead counts while
 * it is open or parked, has no contact of the other product linked and nothing waiting to be
 * sent. One request queues at most `BACKFILL_MAX_LEADS`, spread at `BACKFILL_PER_MINUTE` so
 * new leads are never behind them.
 */
export const BACKFILL_MAX_LEADS = 5_000;
export const BACKFILL_PER_MINUTE = 100;
/**
 * Two leads of one person in a request are due this far apart, so the second finds the
 * contact the first one made. Longer than the first retry of a failed send (1 minute).
 */
export const BACKFILL_SAME_PERSON_GAP_MINUTES = 5;

/** Why the leads cannot be sent now. `automation_off`: the "new lead" automation of the app is switched off. */
export const integrationBackfillBlock = z.enum(['not_connected', 'automation_off']);
export type IntegrationBackfillBlock = z.infer<typeof integrationBackfillBlock>;

/** GET /integrations/hubspot/backfill. */
export const integrationBackfillStatus = z.object({
  /** Leads a request would send, all of them (a request takes `max` at most). */
  eligible: z.number().int().min(0),
  /** Earlier leads still waiting to be sent: rows a request here queued, no other kind. */
  sending: z.number().int().min(0),
  block: integrationBackfillBlock.nullable(),
  max: z.number().int().min(1),
  per_minute: z.number().int().min(1),
});
export type IntegrationBackfillStatus = z.infer<typeof integrationBackfillStatus>;

/** POST /integrations/hubspot/backfill. */
export const integrationBackfillResponse = z.object({
  queued: z.number().int().min(0),
  /** Eligible leads left for another request. */
  remaining: z.number().int().min(0),
});
export type IntegrationBackfillResponse = z.infer<typeof integrationBackfillResponse>;

/** About how long `count` queued leads take, in whole minutes (1 at least). */
export function backfillMinutes(count: number, perMinute: number = BACKFILL_PER_MINUTE): number {
  return Math.max(1, Math.ceil(count / perMinute));
}

/*
 * Contacts brought in from a HubSpot list as leads (ADR 0055, inbound). One run reads one list
 * into one funnel. A lead it makes carries no consent to be called.
 */

/** New leads one run makes at most; the rest of the list is left for another run. */
export const HUBSPOT_IMPORT_MAX_LEADS = 5_000;
/** List members one run reads at most, so a repeat over a long list still ends. */
export const HUBSPOT_IMPORT_MAX_READ = 50_000;
/** Members read from HubSpot per page, and written in one transaction. */
export const HUBSPOT_IMPORT_PAGE = 50;
/** A run nothing has moved for this long was lost with its worker: the next request closes it and starts. */
export const HUBSPOT_IMPORT_STALE_MS = 15 * 60_000;
/** The `source` of a lead a run makes. */
export const HUBSPOT_LEAD_SOURCE = 'hubspot';

/** `manual`: a static list; `dynamic`: a filter HubSpot keeps up to date; `snapshot`: a filter applied once. */
export const hubspotListKind = z.enum(['manual', 'dynamic', 'snapshot']);
export type HubSpotListKind = z.infer<typeof hubspotListKind>;

export const hubspotList = z.object({
  id: z.string(),
  name: z.string(),
  kind: hubspotListKind,
  /** Contacts in the list, when HubSpot said. */
  size: z.number().int().min(0).nullable(),
});
export type HubSpotList = z.infer<typeof hubspotList>;

/** GET /integrations/hubspot/lists. */
export const hubspotListsQuery = z.object({ query: z.string().trim().max(100).optional() });
export type HubSpotListsQuery = z.infer<typeof hubspotListsQuery>;
export const hubspotListsResponse = z.object({
  items: z.array(hubspotList),
  /** True when the account has more lists than were returned: search by name to find the rest. */
  more: z.boolean(),
});
export type HubSpotListsResponse = z.infer<typeof hubspotListsResponse>;

/**
 * Why a run ended before the end of the list. `plan_limit`: the plan stores no more leads;
 * `max_leads` / `max_read`: the run's own caps, and another run carries on.
 */
export const hubspotImportStop = z.enum(['plan_limit', 'max_leads', 'max_read']);
export type HubSpotImportStop = z.infer<typeof hubspotImportStop>;

/**
 * Why a run failed, as far as a customer can act on it. `list_gone`: the list was deleted in
 * HubSpot; `funnel_gone`: the funnel was archived or deleted; `interrupted`: the run stopped
 * and never came back.
 */
export const hubspotImportFailure = z.enum(['list_gone', 'funnel_gone', 'not_connected', 'not_in_plan', 'permission', 'unreachable', 'interrupted']);
export type HubSpotImportFailure = z.infer<typeof hubspotImportFailure>;

export const hubspotImportCounts = z.object({
  /** List members looked at so far. */
  read: z.number().int().min(0),
  /** New leads. */
  created: z.number().int().min(0),
  /** People who already had an open lead in the funnel, or were brought in before. */
  existing: z.number().int().min(0),
  /** Of `existing`: leads that had an empty name or email filled from the contact. Nothing is ever overwritten. */
  updated: z.number().int().min(0).default(0),
  /** Contacts with no phone number at all. */
  no_phone: z.number().int().min(0),
  /** Contacts whose phone number is not a real one. */
  invalid_phone: z.number().int().min(0),
  /** Members HubSpot listed and then had no contact for (deleted meanwhile). */
  gone: z.number().int().min(0),
});
export type HubSpotImportCounts = z.infer<typeof hubspotImportCounts>;

export const hubspotImportRun = z.object({
  id: z.string().uuid(),
  status: z.enum(['running', 'done', 'failed']),
  list: z.object({ id: z.string(), name: z.string().nullable(), size: z.number().int().min(0).nullable() }),
  /** Null once the funnel is gone. */
  funnel: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
  counts: hubspotImportCounts,
  stopped: hubspotImportStop.nullable(),
  failure: hubspotImportFailure.nullable(),
  started_at: isoDateTime,
  finished_at: isoDateTime.nullable(),
});
export type HubSpotImportRun = z.infer<typeof hubspotImportRun>;

/**
 * What stops a run from starting. `permission_missing`: the account was connected before we
 * asked to read lists, so the owner connects it again.
 */
export const hubspotImportBlock = z.enum(['not_connected', 'needs_reconnect', 'permission_missing']);
export type HubSpotImportBlock = z.infer<typeof hubspotImportBlock>;

export interface HubSpotImportFacts {
  connection: { status: string; scopes: readonly string[] } | null;
}

export function hubspotImportBlockOf(facts: HubSpotImportFacts): HubSpotImportBlock | null {
  if (!facts.connection) return 'not_connected';
  if (facts.connection.status !== 'active') return 'needs_reconnect';
  return facts.connection.scopes.includes(HUBSPOT_IMPORT_SCOPE) ? null : 'permission_missing';
}

/** GET /integrations/hubspot/import. */
export const hubspotImportStatus = z.object({
  block: hubspotImportBlock.nullable(),
  /** The newest run, running or finished; null when there never was one. */
  run: hubspotImportRun.nullable(),
  /** Leads the plan still has room for. */
  room: z.number().int().min(0),
  max_leads: z.number().int().min(1),
});
export type HubSpotImportStatus = z.infer<typeof hubspotImportStatus>;

/** POST /integrations/hubspot/import. */
export const startHubSpotImportRequest = z.object({
  list_id: z.string().regex(/^\d{1,20}$/, 'Choose a list.'),
  funnel_id: z.string().uuid(),
});
export type StartHubSpotImportRequest = z.infer<typeof startHubSpotImportRequest>;

/*
 * Zoho CRM, inbound (ADR 0056): one view of the Leads module into one funnel. The run, its
 * counts, its stops and its failures are the HubSpot import's shapes: a "list" here is a view.
 */

/** The `source` of a lead a Zoho run makes. */
export const ZOHO_LEAD_SOURCE = 'zoho';
/** Leads read from Zoho per page, and written in one transaction. */
export const ZOHO_IMPORT_PAGE = 50;

/** A view of the Leads module, as the business named it in Zoho. Zoho does not say how many leads it holds. */
export const zohoView = z.object({ id: z.string(), name: z.string() });
export type ZohoView = z.infer<typeof zohoView>;
/** GET /integrations/zoho/views. */
export const zohoViewsResponse = z.object({ items: z.array(zohoView) });
export type ZohoViewsResponse = z.infer<typeof zohoViewsResponse>;

/** POST /integrations/zoho/import. */
export const startZohoImportRequest = z.object({
  view_id: z.string().regex(/^\d{1,30}$/, 'Choose a view.'),
  funnel_id: z.string().uuid(),
});
export type StartZohoImportRequest = z.infer<typeof startZohoImportRequest>;

export function zohoImportBlockOf(facts: HubSpotImportFacts): HubSpotImportBlock | null {
  if (!facts.connection) return 'not_connected';
  if (facts.connection.status !== 'active') return 'needs_reconnect';
  return facts.connection.scopes.includes(ZOHO_IMPORT_SCOPE) ? null : 'permission_missing';
}

/** The phone a Zoho lead is brought in under: its phone number, else its mobile number. */
export function zohoLeadPhones(fields: Record<string, string | null | undefined>): string[] {
  return [fields.Phone, fields.Mobile].map((v) => (typeof v === 'string' ? v.trim() : '')).filter((v) => v !== '');
}

/** The phone a HubSpot contact is brought in under: its phone number, else its mobile number. */
export function hubspotContactPhones(properties: Record<string, string | null | undefined>): string[] {
  return [properties.phone, properties.mobilephone].map((v) => (typeof v === 'string' ? v.trim() : '')).filter((v) => v !== '');
}

/**
 * How the browser comes back: `/app/settings/?tab=integrations&app=hubspot&hubspot=<outcome>`.
 * `denied` = the person cancelled; `scopes_missing` = the grant lacks a permission;
 * `expired` = the link was older than ten minutes, already used, or opened in another browser.
 */
export const integrationReturnOutcome = z.enum(['connected', 'denied', 'scopes_missing', 'expired', 'failed']);
export type IntegrationReturnOutcome = z.infer<typeof integrationReturnOutcome>;

/**
 * Zoho's return (`&zoho=<outcome>`) has one more: `no_account` = the person signed in and
 * their Zoho account has no Zoho CRM in it, so there was nothing to agree to.
 */
export const zohoReturnOutcome = z.enum([...integrationReturnOutcome.options, 'no_account']);
export type ZohoReturnOutcome = z.infer<typeof zohoReturnOutcome>;

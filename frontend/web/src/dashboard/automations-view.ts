import {
  type AutomationFailure,
  type AutomationItem,
  type AutomationsResponse,
  type IntegrationBackfillStatus,
  type IntegrationItem,
  type IntegrationReturnOutcome,
  backfillMinutes,
  integrationReturnOutcome,
  type ZohoReturnOutcome,
  zohoReturnOutcome,
} from '@portal/schemas';

/** Why a switch cannot be moved, judged before the request is sent. Off is never blocked. */
export type SwitchBlock = 'not_in_plan' | null;

export function switchBlock(
  list: Pick<AutomationsResponse, 'included_in_plan'>,
  item: Pick<AutomationItem, 'enabled'>,
): SwitchBlock {
  return !item.enabled && !list.included_in_plan ? 'not_in_plan' : null;
}

/** The plan notice shows only while something could still be switched on. */
export function showPlanNotice(
  list: Pick<AutomationsResponse, 'included_in_plan' | 'items'>,
): boolean {
  return !list.included_in_plan && list.items.length > 0;
}

/** "Not available yet" is said while the portal has no connect flow and there is something to choose. */
export function showNotYetNotice(
  list: Pick<AutomationsResponse, 'connect_available' | 'items'>,
): boolean {
  return !list.connect_available && list.items.length > 0;
}

/** The apps of the catalogue, each with its automations: the cards of the Integrations screen. */
export interface AppGroup<T> {
  /** The app's name as a URL value (`zoho-crm`): `?app=` on the settings page. */
  key: string;
  name: string;
  items: T[];
  /** How many of its automations are switched on. */
  on: number;
}

export function appKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** One group per app, in the order the catalogue first names it; automations keep their order. */
export function appGroups<T extends Pick<AutomationItem, 'app_name' | 'enabled'>>(
  items: readonly T[],
): AppGroup<T>[] {
  const groups = new Map<string, AppGroup<T>>();
  for (const item of items) {
    const key = appKey(item.app_name);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { key, name: item.app_name, items: [], on: 0 }));
    group.items.push(item);
    if (item.enabled) group.on++;
  }
  return [...groups.values()];
}

/**
 * The settings tab is offered to owners and admins of a workspace with integrations switched
 * on. The Leads flag switches them on too.
 */
export function showIntegrationsTab(canAdmin: boolean, flags: Record<string, boolean> | undefined): boolean {
  return canAdmin && (flags?.integrations === true || flags?.leads === true);
}

/**
 * What an app's connection panel shows (ADR 0055). Pure, so each state is tested without
 * rendering:
 *
 * - `none`: this environment cannot connect the app; the screen-wide notice already says so.
 * - `not_in_plan`: no connection and a pack without integrations; the plan notice says so.
 * - `connect`: the Connect button.
 * - `connected` / `needs_reconnect`: the account, and Disconnect.
 *
 * A connection that exists is always shown, whatever the plan or the environment now says,
 * so it can be disconnected.
 */
export type ConnectionPanel = 'none' | 'not_in_plan' | 'connect' | 'connected' | 'needs_reconnect';

export function connectionPanel(
  item: Pick<IntegrationItem, 'available' | 'connection'> | undefined,
  list: Pick<AutomationsResponse, 'included_in_plan'>,
): ConnectionPanel {
  if (!item) return 'none';
  if (item.connection) return item.connection.status === 'active' ? 'connected' : 'needs_reconnect';
  if (!item.available) return 'none';
  return list.included_in_plan ? 'connect' : 'not_in_plan';
}

/** The connection of the app a card or a row belongs to: the provider id is the app's key. */
export function connectionOf<T extends Pick<IntegrationItem, 'provider'>>(
  items: readonly T[] | undefined,
  appName: string,
): T | undefined {
  const key = appKey(appName);
  return items?.find((item) => item.provider === key);
}

export type RowNotice = 'connect_app' | 'no_sends_yet' | 'checking' | 'reconnect' | 'failing' | 'running' | null;

/**
 * What an automation's row says under its description. On and not running means one of two
 * things: its app can be connected here and is not (`connect_app`), or Oraly has no way to
 * send to that app yet (`no_sends_yet`), and the row must not promise otherwise. `checking`:
 * the connection is new and nothing has proved it yet; events are sent all the same.
 */
export function rowNotice(item: Pick<AutomationItem, 'status'>, connectable: boolean): RowNotice {
  switch (item.status) {
    case 'off':
      return null;
    case 'not_running':
      return connectable ? 'connect_app' : 'no_sends_yet';
    case 'checking':
      return 'checking';
    case 'needs_reconnect':
      return 'reconnect';
    case 'failing':
      return 'failing';
    case 'running':
      return 'running';
  }
}

/**
 * What a failing automation's row blames. With no failed send in the period the failing thing
 * is the check of the connection, and the row must not say "the last send failed".
 */
export function failingCause(item: Pick<AutomationItem, 'recent'>): 'check' | 'send' {
  return item.recent.failed === 0 ? 'check' : 'send';
}

/** The sends of one app's automations that did not go through, in the order the API gave them. */
export function failuresOf<T extends Pick<AutomationFailure, 'automation_id'>>(
  failures: readonly T[] | undefined,
  automations: readonly Pick<AutomationItem, 'id'>[],
): T[] {
  const ids = new Set(automations.map((a) => a.id));
  return (failures ?? []).filter((f) => ids.has(f.automation_id));
}

/** Whether the app has anything for the list of failed sends: asked for only then. */
export function hasFailedSends(automations: readonly Pick<AutomationItem, 'recent'>[]): boolean {
  return automations.some((a) => a.recent.failed > 0 || a.recent.ambiguous > 0);
}

/** Why one send did not go through, as a copy key. `unknown` when the cause is none we name. */
export type FailureCause = NonNullable<AutomationFailure['kind']> | 'ambiguous' | 'unknown';

export function failureCause(failure: Pick<AutomationFailure, 'status' | 'kind'>): FailureCause {
  return failure.status === 'ambiguous' ? 'ambiguous' : (failure.kind ?? 'unknown');
}

/** Who a failed send was for: the name, else the number, else nothing we can show. */
export type FailureLead = { kind: 'name' | 'phone'; text: string } | { kind: 'unnamed' | 'gone' };

export function failureLead(lead: AutomationFailure['lead']): FailureLead {
  if (!lead) return { kind: 'gone' };
  const name = lead.name?.trim();
  if (name) return { kind: 'name', text: name };
  return lead.phone ? { kind: 'phone', text: lead.phone } : { kind: 'unnamed' };
}

/**
 * The `?hubspot=` the API's redirect lands with, as an outcome to announce once. Anything
 * else (absent, typed by hand) is null, so no message is invented for it.
 */
export function integrationReturn(param: string | null): IntegrationReturnOutcome | null {
  const parsed = integrationReturnOutcome.safeParse(param);
  return parsed.success ? parsed.data : null;
}

/** Where a business with no Zoho CRM makes one. Zoho's own sign-up page, opened in a new tab. */
export const ZOHO_CRM_SIGNUP_URL = 'https://www.zoho.com/crm/signup.html';

/** The same for Zoho's `?zoho=`, which can also say the account has no Zoho CRM. */
export function zohoReturn(param: string | null): ZohoReturnOutcome | null {
  const parsed = zohoReturnOutcome.safeParse(param);
  return parsed.success ? parsed.data : null;
}

export type BackfillPanel =
  | { kind: 'none' }
  | { kind: 'sending'; sending: number }
  | { kind: 'switch_on'; eligible: number }
  | { kind: 'offer'; eligible: number; now: number; minutes: number; more: boolean };

/**
 * What the HubSpot panel says about leads from before the connection. A request in progress is
 * shown before anything else: its leads are no longer counted as waiting to be asked for.
 * `sending` counts only what a request queued, so ordinary lead traffic never hides the offer.
 */
export function backfillPanel(status: IntegrationBackfillStatus | undefined): BackfillPanel {
  if (!status || status.block === 'not_connected') return { kind: 'none' };
  if (status.sending > 0) return { kind: 'sending', sending: status.sending };
  if (status.eligible === 0) return { kind: 'none' };
  if (status.block === 'automation_off') return { kind: 'switch_on', eligible: status.eligible };
  const now = Math.min(status.eligible, status.max);
  return { kind: 'offer', eligible: status.eligible, now, minutes: backfillMinutes(now, status.per_minute), more: status.eligible > status.max };
}

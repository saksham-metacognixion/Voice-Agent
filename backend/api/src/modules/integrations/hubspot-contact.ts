import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import type { ContactLookup, HubSpotContact } from './hubspot.gateway';

/** The person behind a lead, as we hold them. */
export interface LeadPerson {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phoneE164: string | null;
}

/** One lead event, as the stage_history row and its stage recorded it. */
export interface LeadEventFacts {
  funnelName: string;
  stageName: string;
  stageType: 'open' | 'won' | 'lost';
  lostReason: string | null;
  changedAt: Date;
}

const clean = (value: string | null): string | null => (value && value.trim() ? value.trim() : null);

/** HubSpot's standard contact fields for a person. Only what we hold; never an empty value. */
export function standardProperties(person: LeadPerson): Record<string, string> {
  const fields: Record<string, string | null> = {
    firstname: clean(person.firstName),
    lastname: clean(person.lastName),
    phone: clean(person.phoneE164),
    email: clean(person.email)?.toLowerCase() ?? null,
  };
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== null));
}

/** Of our standard values, the ones the contact has nothing in. A value the business holds is never overwritten (ADR 0055 §6). */
export function fillEmpty(existing: HubSpotContact['properties'], ours: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(ours).filter(([name]) => !clean(existing[name] ?? null)));
}

/** Our own properties: the only ones we overwrite. An open or won lead clears the lost reason. */
export function ownProperties(event: LeadEventFacts): Record<string, string> {
  return {
    oraly_funnel: event.funnelName,
    oraly_stage: event.stageName,
    oraly_lead_status: event.stageType,
    oraly_lost_reason: event.stageType === 'lost' ? (event.lostReason ?? '') : '',
    oraly_stage_changed_at: event.changedAt.toISOString(),
  };
}

/** Whether the lead's number is on the workspace's do-not-call list, as HubSpot's checkbox takes it. */
export function dncProperties(listed: boolean): Record<string, string> {
  return { oraly_do_not_call: listed ? 'true' : 'false' };
}

/** How a lead is looked for: by email when it has one, else by phone (ADR 0055 §5). Null: nothing to look for. */
export function contactLookup(person: LeadPerson): ContactLookup | null {
  const email = clean(person.email)?.toLowerCase() ?? null;
  const phone = clean(person.phoneE164);
  if (!email && !phone) return null;
  const parsed = phone ? parsePhoneNumberFromString(phone) : undefined;
  return { email, phone, nationalPhone: parsed?.nationalNumber ?? null };
}

export const DELIVERY_MAX_ATTEMPTS = 8;
/** A row waits this long for a reconnect, or for anything else, before it is written off (ADR 0055 §7). */
export const DELIVERY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** How long a row waits while the connection needs the owner. */
export const RECONNECT_WAIT_MS = 30 * 60_000;

/** The wait before attempt `attempts + 1`: 1, 2, 4 … minutes, an hour at most; longer when HubSpot asked for longer. */
export function retryDelayMs(attempts: number, retryAfterMs: number | null): number {
  const backoff = Math.min(60, 2 ** Math.max(0, attempts - 1)) * 60_000;
  return Math.max(backoff, retryAfterMs ?? 0);
}

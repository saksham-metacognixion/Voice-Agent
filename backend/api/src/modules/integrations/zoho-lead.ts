import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import type { LeadEventFacts, LeadPerson } from './hubspot-contact';

/*
 * What an Oraly lead is in Zoho CRM's Leads module (ADR 0056). Pure: no request is made
 * here. The standard fields are Zoho's own; ours are six custom fields on the module, found by
 * label and written by whatever API name the account gave them.
 */

/** Our own fields on Zoho's Leads module, and the only ones we overwrite. */
export const ZOHO_OWN_FIELDS = [
  { key: 'funnel', label: 'Oraly Funnel', type: 'text' },
  { key: 'stage', label: 'Oraly Stage', type: 'text' },
  { key: 'status', label: 'Oraly Lead Status', type: 'text' },
  { key: 'lostReason', label: 'Oraly Lost Reason', type: 'text' },
  { key: 'changedAt', label: 'Oraly Stage Changed At', type: 'datetime' },
  { key: 'doNotCall', label: 'Oraly Do Not Call', type: 'boolean' },
] as const;
export type ZohoOwnFieldKey = (typeof ZOHO_OWN_FIELDS)[number]['key'];
/**
 * The API name each of our fields has in one connected account. One the account does not have
 * and would not let us make (its edition's limit on custom fields) is absent.
 */
export type ZohoOwnFields = Partial<Record<ZohoOwnFieldKey, string>>;

/** The standard Leads fields we read to match a lead and fill only when empty. */
export const ZOHO_STANDARD_FIELDS = ['First_Name', 'Last_Name', 'Email', 'Secondary_Email', 'Phone', 'Mobile'] as const;
/** Zoho refuses a lead without a last name. One we do not hold is written as this, on a new lead only. */
export const ZOHO_UNKNOWN_NAME = 'Unknown';

export interface ZohoLookup {
  email: string | null;
  /** The number as we hold it, E.164. */
  phone: string | null;
  /** The same number without its country code, as a business often types it. */
  nationalPhone: string | null;
}

const clean = (value: string | null | undefined): string | null => (value && value.trim() ? value.trim() : null);

/** Zoho's standard fields for a person. Only what we hold; never an empty value. */
export function zohoStandardFields(person: LeadPerson): Record<string, string> {
  const fields: Record<string, string | null> = {
    First_Name: clean(person.firstName),
    Last_Name: clean(person.lastName),
    Phone: clean(person.phoneE164),
    Email: clean(person.email)?.toLowerCase() ?? null,
  };
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== null));
}

/**
 * The standard fields of a lead we are about to create. Zoho requires a last name: a person
 * known by one name gets it as the last name, and a caller known only by a number or an
 * address is named by it, so the business can tell its new leads apart.
 */
export function zohoNewLeadFields(person: LeadPerson): Record<string, string> {
  const fields = zohoStandardFields(person);
  if (fields.Last_Name) return fields;
  const { First_Name: first, ...rest } = fields;
  return { ...rest, Last_Name: first ?? fields.Phone ?? fields.Email ?? ZOHO_UNKNOWN_NAME };
}

/** Of our standard values, the ones the Zoho lead has nothing in. A value the business holds is never overwritten (ADR 0055 §6). */
export function zohoFillEmpty(existing: Record<string, string | null>, ours: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(ours).filter(([name]) => !clean(existing[name])));
}

/** Zoho's date-time: ISO 8601 to the second with an offset. It takes neither milliseconds nor `Z`. */
export function zohoDateTime(at: Date): string {
  return `${at.toISOString().slice(0, 19)}+00:00`;
}

/** Our own fields for an event, under the account's names for them. An open or won lead clears the lost reason. */
export function zohoOwnValues(names: ZohoOwnFields, event: LeadEventFacts): Record<string, string | null> {
  const values: Record<Exclude<ZohoOwnFieldKey, 'doNotCall'>, string | null> = {
    funnel: event.funnelName,
    stage: event.stageName,
    status: event.stageType,
    lostReason: event.stageType === 'lost' ? (event.lostReason ?? null) : null,
    changedAt: zohoDateTime(event.changedAt),
  };
  return Object.fromEntries(ZOHO_OWN_FIELDS.flatMap(({ key }) => (key !== 'doNotCall' && names[key] ? [[names[key], values[key]]] : [])));
}

/**
 * Our do-not-call checkbox, under the account's name for it; empty when the account has no
 * such field. Nothing of Zoho's own (its Email Opt Out, its consent records) is touched.
 */
export function zohoDncValue(names: ZohoOwnFields, listed: boolean): Record<string, boolean> {
  return names.doNotCall ? { [names.doNotCall]: listed } : {};
}

/** How a lead is looked for: by email when it has one, else by phone (ADR 0055 §5). Null: nothing to look for. */
export function zohoLookup(person: LeadPerson): ZohoLookup | null {
  const email = clean(person.email)?.toLowerCase() ?? null;
  const phone = clean(person.phoneE164);
  if (!email && !phone) return null;
  const parsed = phone ? parsePhoneNumberFromString(phone) : undefined;
  return { email, phone, nationalPhone: parsed?.nationalNumber ?? null };
}

const digits = (value: string | null | undefined): string => (value ?? '').replace(/\D/g, '');

/**
 * Whether a lead Zoho's search returned is the person looked for. Zoho's search is loose: it
 * answers records that contain the value, and similar-looking ones. So each result is held to
 * the email exactly (case apart), or to the number digit for digit, with or without its
 * country code, however the business typed it.
 */
export function zohoMatches(lookup: ZohoLookup, fields: Record<string, string | null>): boolean {
  if (lookup.email) return [fields.Email, fields.Secondary_Email].some((held) => clean(held)?.toLowerCase() === lookup.email);
  const wanted = [digits(lookup.phone), digits(lookup.nationalPhone)].filter((d) => d.length >= 5);
  return [fields.Phone, fields.Mobile].some((held) => {
    const have = digits(held);
    return have !== '' && wanted.some((d) => d === have || d === have.replace(/^0+/, ''));
  });
}

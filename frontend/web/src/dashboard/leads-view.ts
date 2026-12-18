import { HUBSPOT_LEAD_SOURCE, ZOHO_LEAD_SOURCE, LEAD_CONSENT_EVIDENCE_MAX, type FunnelResponse, type GrantedConsentSource, type LeadSummary } from '@portal/schemas';

/** A lead's name as one line; null when the person has none on record. */
export function leadName(contact: Pick<LeadSummary['contact'], 'first_name' | 'last_name'>): string | null {
  const name = [contact.first_name, contact.last_name].map((part) => part?.trim() ?? '').filter(Boolean).join(' ');
  return name === '' ? null : name;
}

/**
 * Where a lead came from, for the Source column. A lead with no source was made in Oraly (by
 * hand or from a call); anything else that is not an app we import from is shown in its own words.
 */
export type LeadSource = { kind: 'hubspot' } | { kind: 'zoho' } | { kind: 'oraly' } | { kind: 'other'; text: string };

export function leadSource(source: string | null): LeadSource {
  const text = source?.trim() ?? '';
  if (text === '') return { kind: 'oraly' };
  if (text.toLowerCase() === HUBSPOT_LEAD_SOURCE) return { kind: 'hubspot' };
  return text.toLowerCase() === ZOHO_LEAD_SOURCE ? { kind: 'zoho' } : { kind: 'other', text };
}

/** The names a lead's workflow and stage ids stand for; null for one that is no longer there. */
export function leadPlace(
  lead: Pick<LeadSummary, 'funnel_id' | 'stage_id'>,
  funnels: readonly Pick<FunnelResponse, 'id' | 'name' | 'stages'>[] | undefined,
): { workflow: string | null; stage: string | null } {
  const funnel = funnels?.find((f) => f.id === lead.funnel_id);
  return { workflow: funnel?.name ?? null, stage: funnel?.stages.find((s) => s.id === lead.stage_id)?.name ?? null };
}

/** Whether calling consent is on record. Without it the lead is never called. */
export function hasCallingConsent(lead: Pick<LeadSummary, 'consent_source'>): boolean {
  return lead.consent_source !== 'none';
}

/**
 * What the consent button does for a lead: a suggestion heard on a call is reviewed first,
 * consent on record is viewed, anything else is the form. A lead never has both: nothing is
 * suggested for a lead that already holds consent.
 */
export function consentAction(lead: Pick<LeadSummary, 'consent_source' | 'consent_suggested'>): 'review' | 'manage' | 'record' {
  if (hasCallingConsent(lead)) return 'manage';
  return lead.consent_suggested ? 'review' : 'record';
}

/** The ways a person can have agreed, in the order the form offers them. */
/** How consent can be recorded by hand. `call` is never typed: it comes from a confirmed suggestion. */
export type TypedConsentSource = Exclude<GrantedConsentSource, 'call'>;
export const CONSENT_SOURCES: readonly TypedConsentSource[] = ['web_form', 'phone_optin', 'written', 'existing_customer', 'other'];

/** A local calendar day as a date input holds it (`2026-12-17`). */
export function dateInputValue(day: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}

export interface ConsentForm {
  givenBy: string;
  /** A date input's value. */
  date: string;
  source: TypedConsentSource | '';
  evidence: string;
}

export type ConsentProblem = 'givenBy' | 'date' | 'future' | 'source' | 'evidence' | 'evidenceLong';

/** What stops a consent form from being sent, one kind per field at most, in the form's order. */
export function consentProblems(form: ConsentForm, now: Date): ConsentProblem[] {
  const problems: ConsentProblem[] = [];
  if (form.givenBy.trim() === '') problems.push('givenBy');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date) || Number.isNaN(new Date(`${form.date}T12:00:00`).getTime())) problems.push('date');
  else if (form.date > dateInputValue(now)) problems.push('future');
  if (form.source === '') problems.push('source');
  const evidence = form.evidence.trim();
  if (evidence === '') problems.push('evidence');
  else if (evidence.length > LEAD_CONSENT_EVIDENCE_MAX) problems.push('evidenceLong');
  return problems;
}

/**
 * The instant sent for a chosen day: now for today, else noon of that day on this device, so
 * the day reads the same in a nearby time zone and is never ahead of the server's clock.
 */
export function consentGivenAt(date: string, now: Date): string {
  return date === dateInputValue(now) ? now.toISOString() : new Date(`${date}T12:00:00`).toISOString();
}

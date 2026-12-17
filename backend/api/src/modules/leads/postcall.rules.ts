import { type JudgedFieldUpdate, type JudgedStageDecision, type LeadField, TEST_TRANSCRIPT_MIN } from '@portal/schemas';

/*
 * The parts of the post-call job that decide something and touch nothing (CRM §9.2, §9.3;
 * ADR 0053 §16). The service reads, asks the model and writes; what is written is settled here.
 */

/** The feature flag that lets a judged decision move a lead without a person. Off: every move waits for one. */
export const AUTO_APPLY_FLAG = 'leads_auto_apply';
/** Off = the after-call read suggests no consent (ADR 0053 §18). */
export const CONSENT_SUGGESTIONS_FLAG = 'leads_consent_suggestions';

export interface PostcallCall {
  isTest: boolean;
  channel: string;
  status: string;
  purgedAt: Date | null;
  leadProcessedAt: Date | null;
}

/** Why a call is none of the job's business, or null when it is. */
export function callSkipped(call: PostcallCall | null): 'no_call' | 'processed' | 'test' | 'not_phone' | 'declined' | 'purged' | null {
  if (!call) return 'no_call';
  if (call.leadProcessedAt) return 'processed';
  if (call.isTest) return 'test';
  if (call.channel !== 'phone') return 'not_phone';
  if (call.status === 'declined') return 'declined';
  if (call.purgedAt) return 'purged';
  return null;
}

/**
 * Whether anybody spoke: a transcript with a caller's turn in it. A call nobody answered, or one
 * that ended on the greeting, is not a touch and is never read by the model (CRM §9.3).
 */
export function conversationHappened(transcript: string | null | undefined): boolean {
  const text = transcript?.trim() ?? '';
  if (text.length < TEST_TRANSCRIPT_MIN) return false;
  return /^\s*user\s*:\s*\S/im.test(text);
}

/** The party of a call that is not us: the caller on an inbound call, the person rung on an outbound one. */
export function otherParty(call: { direction: string; fromNumber: string | null; toNumber: string | null }): string | null {
  const number = call.direction === 'outbound' ? call.toNumber : call.fromNumber;
  return number && /^\+[1-9]\d{6,14}$/.test(number) ? number : null;
}

const confidenceOf = (field: LeadField): number => field.confidence ?? 1;
const hasValue = (field: LeadField | undefined): field is LeadField => field !== undefined && field.value !== null && field.value !== '';

/**
 * The card after a call's field updates. "A card field is never overwritten with
 * lower-confidence data than it already has" (CRM §9.3): a typed value counts as certain, a
 * confirmed one is not replaced by an unconfirmed one, and an equal value is left as it is.
 */
export function mergeCallFields(
  existing: Readonly<Record<string, LeadField>>,
  updates: readonly JudgedFieldUpdate[],
  callId: string,
  now: Date,
): { fields: Record<string, LeadField>; written: string[]; kept: string[] } {
  const fields: Record<string, LeadField> = { ...existing };
  const written: string[] = [];
  const kept: string[] = [];
  for (const update of updates) {
    const current = existing[update.key];
    if (hasValue(current)) {
      const weaker = update.confidence < confidenceOf(current) || (current.confirmed && !update.confirmed);
      if (weaker || current.value === update.value) {
        if (current.value !== update.value) kept.push(update.key);
        continue;
      }
    }
    fields[update.key] = { value: update.value, origin: 'call', confidence: update.confidence, confirmed: update.confirmed, call_id: callId, updated_at: now.toISOString() };
    written.push(update.key);
  }
  return { fields, written, kept };
}

/**
 * The decision as the job acts on it. While the auto-apply flag is off a move the code would
 * make waits for a person instead, with one exception: a do-not-call request is never held.
 */
export function heldDecision(decision: JudgedStageDecision, autoApply: boolean): { decision: JudgedStageDecision; held: boolean } {
  if (decision.outcome !== 'apply' || autoApply) return { decision, held: false };
  if (decision.adjustments.some((a) => a.kind === 'dnc_requested')) return { decision, held: false };
  // A "stuck" reading moves nothing: the detector raises the flag from the counts, so there is nothing to hold.
  if (decision.decision === 'stuck') return { decision, held: false };
  return { decision: { ...decision, outcome: 'review' }, held: true };
}

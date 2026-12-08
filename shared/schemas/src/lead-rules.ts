import { zonedInstant } from './booking.js';
import type { FunnelHandoffRule, TimeRule } from './leads.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/;
const ABSOLUTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

function realDate(date: string): boolean {
  const m = DATE.exec(date);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const utc = new Date(Date.UTC(y, mo - 1, d));
  return utc.getUTCFullYear() === y && utc.getUTCMonth() === mo - 1 && utc.getUTCDate() === d;
}

/**
 * The instant a card field names, or null when it names none. A date alone is the start of
 * that day in the workspace's zone; a time without an offset is the workspace's wall clock.
 * Anything else ("Friday at 3", a number) is not a date and is never guessed at.
 */
export function fieldInstant(value: unknown, timeZone: string): number | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (DATE.test(text)) return realDate(text) ? zonedInstant(text, 0, timeZone) : null;
  const local = LOCAL.exec(text);
  if (local) {
    const [hours, minutes] = [Number(local[2]), Number(local[3])];
    if (!realDate(local[1]!) || hours > 23 || minutes > 59) return null;
    return zonedInstant(local[1]!, hours * 60 + minutes, timeZone);
  }
  if (!ABSOLUTE.test(text)) return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : at;
}

/** When a stage's time rule falls due for a lead (CRM §5.4), or null while its field holds no date. */
export function timeRuleDue(rule: Pick<TimeRule, 'field' | 'after_hours'>, fields: Record<string, { value?: unknown } | undefined>, timeZone: string): number | null {
  const at = fieldInstant(fields[rule.field]?.value, timeZone);
  return at === null ? null : at + rule.after_hours * HOUR_MS;
}

export interface HandoffCandidate {
  stage_id: string;
  status: string;
  lost_reason: string | null;
  entered_stage_at: Date;
}

/**
 * The funnel hand-off rule a closed lead falls under now (CRM §5.5), the first that fits:
 * it starts at the lead's stage, names the lead's lost reason (or none, which is every
 * reason, and the only kind a Won lead can match) and its days have passed.
 */
export function dueHandoffRule(rules: readonly FunnelHandoffRule[], lead: HandoffCandidate, now: Date): FunnelHandoffRule | null {
  if (lead.status !== 'won' && lead.status !== 'lost') return null;
  for (const rule of rules) {
    if (rule.from_stage_id !== lead.stage_id) continue;
    if (rule.lost_reasons.length > 0 && !(lead.status === 'lost' && lead.lost_reason !== null && (rule.lost_reasons as readonly string[]).includes(lead.lost_reason))) continue;
    if (lead.entered_stage_at.getTime() + rule.after_days * DAY_MS > now.getTime()) continue;
    return rule;
  }
  return null;
}

/** A rule-made task's title: `{{lead_name}}` and `{{stage}}` filled in, anything else dropped. */
export function ruleTaskTitle(template: string | null | undefined, facts: { lead_name: string; stage: string }): string {
  const text = (template?.trim() || 'Follow up: {{lead_name}} at {{stage}}')
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (_all, name: string) => (name === 'lead_name' ? facts.lead_name : name === 'stage' ? facts.stage : ''))
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 200);
}

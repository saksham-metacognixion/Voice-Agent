import { Prisma } from '@portal/db';
import {
  type LeadField,
  type LeadFilters,
  type LeadLink,
  type LeadSort,
  type LeadSummary,
  type LeadTimelineItem,
  consentSource,
  leadActivityType,
  leadActorType,
  leadField,
  leadNextAction,
  leadPhoneType,
  lostReason,
} from '@portal/schemas';
import { maskNumber } from '../../common/mask';
import { csvCell } from '../calls/csv';
import type { WorkspaceContext } from '../auth';

/*
 * How a lead is read: the C1 filters as a Prisma `where`, the order, and the row → response
 * mapping. Pure, so the table, the board and the export cannot read a lead differently.
 */

/** The waiting consent suggestion rides along, so the list can say one is there (ADR 0053 §18). */
export const LEAD_INCLUDE = { contact: true, consentSuggestions: { where: { status: 'pending' }, select: { id: true, expiresAt: true } } } as const;
export type LeadRow = Prisma.LeadGetPayload<{ include: typeof LEAD_INCLUDE }>;
type ActivityRow = Prisma.LeadActivityGetPayload<object>;

/** Open and parked leads: the ones that hold a place in the one-per-contact-per-funnel rule. */
export const LIVE_STATUSES = ['open', 'unreachable', 'bad_number'] as const;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function range(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
  if (!from && !to) return undefined;
  return { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lt: new Date(to) } : {}) };
}

/**
 * The C1 filters. Deleted (and merged) leads are never listed. Free text matches every word
 * against the name, company and email, and against the phone's digits — except for a viewer,
 * whose phone column is masked and must not be readable by searching for it.
 */
export function leadWhere(ctx: WorkspaceContext, f: LeadFilters): Prisma.LeadWhereInput {
  const and: Prisma.LeadWhereInput[] = [];
  const where: Prisma.LeadWhereInput = { tenantId: ctx.workspaceId, deletedAt: null };
  if (f.funnel_id) where.funnelId = f.funnel_id;
  if (f.stage_id) where.stageId = f.stage_id;
  if (f.list_id) where.listId = f.list_id;
  if (f.status) where.status = f.status;
  if (f.outcome) where.lastOutcome = f.outcome;
  if (f.stuck !== undefined) where.stuck = f.stuck;
  if (f.needs_review !== undefined) where.needsReview = f.needs_review;
  if (f.consent) where.consentSource = f.consent === 'no' ? 'none' : { not: 'none' };
  if (f.owner) where.ownerUserId = f.owner === 'none' ? null : f.owner === 'me' ? ctx.userId : f.owner;
  if (f.tag) where.tags = { has: f.tag };
  const created = range(f.created_from, f.created_to);
  if (created) where.createdAt = created;
  const lastCall = range(f.last_call_from, f.last_call_to);
  if (lastCall) where.lastCallAt = lastCall;
  if (f.q) {
    for (const word of f.q.split(/\s+/).filter(Boolean).slice(0, 5)) {
      const contains = { contains: word, mode: 'insensitive' as const };
      const digits = word.replace(/\D/g, '');
      const phone = ctx.role !== 'viewer' && digits.length >= 3 && digits.length === word.replace(/[\s().+-]/g, '').length ? [{ phoneE164: { contains: digits } }] : [];
      and.push({ contact: { OR: [{ firstName: contains }, { lastName: contains }, { company: contains }, { email: contains }, ...phone] } });
    }
  }
  return and.length ? { AND: [where, ...and] } : where;
}

export function leadOrder(sort: LeadSort, order: 'asc' | 'desc'): Prisma.LeadOrderByWithRelationInput[] {
  return sort === 'entered_stage_at' ? [{ enteredStageAt: order }, { id: order }] : [{ createdAt: order }, { id: order }];
}

function parsed<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, value: unknown, fallback: T): T {
  const result = schema.safeParse(value);
  return result.success ? result.data : fallback;
}

/** `leads.fields_json`, one key at a time: an unreadable entry is dropped, never the whole card. */
export function readFields(value: unknown): Record<string, LeadField> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, LeadField> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const field = leadField.safeParse(v);
    if (field.success) out[k] = field.data;
  }
  return out;
}

export function toSummary(row: LeadRow, viewerRole: WorkspaceContext['role'], dnc: ReadonlySet<string>): LeadSummary {
  const masked = viewerRole === 'viewer';
  const c = row.contact;
  return {
    id: row.id,
    contact: {
      id: c.id,
      phone: masked ? (maskNumber(c.phoneE164) ?? '') : c.phoneE164,
      phone_masked: masked,
      phone_type: parsed(leadPhoneType.nullable(), c.phoneType, null),
      email: c.email,
      first_name: c.firstName,
      last_name: c.lastName,
      company: c.company,
      timezone: c.timezone,
      language: c.language,
    },
    funnel_id: row.funnelId,
    stage_id: row.stageId,
    list_id: row.listId,
    position: row.position,
    owner_user_id: row.ownerUserId,
    source: row.source,
    consent_source: parsed(consentSource, row.consentSource, 'none'),
    consent_at: iso(row.consentAt),
    consent_suggested: row.consentSuggestions.some((s) => s.expiresAt.getTime() > Date.now()),
    interest_level: row.interestLevel,
    status: row.status,
    lost_reason: parsed(lostReason.nullable(), row.lostReason, null),
    value: row.value === null ? null : row.value.toNumber(),
    stuck: row.stuck,
    stuck_since: iso(row.stuckSince),
    needs_review: row.needsReview,
    dial_paused: row.dialPaused,
    manual_hold: row.manualHold,
    attempts: row.attempts,
    touches: row.touches,
    touches_in_stage: row.touchesInStage,
    entered_stage_at: row.enteredStageAt.toISOString(),
    last_outcome: row.lastOutcome,
    last_call_at: iso(row.lastCallAt),
    next_action_type: parsed(leadNextAction, row.nextActionType, 'none'),
    next_action_at: iso(row.nextActionAt),
    tags: row.tags,
    previous_lead_id: row.previousLeadId,
    dnc: dnc.has(c.phoneE164),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export function toTimelineItem(row: ActivityRow, names: ReadonlyMap<string, string>): LeadTimelineItem {
  const payload = row.payloadJson && typeof row.payloadJson === 'object' && !Array.isArray(row.payloadJson) ? (row.payloadJson as Record<string, unknown>) : null;
  return {
    id: row.id,
    lead_id: row.leadId,
    type: parsed(leadActivityType, row.type, 'note'),
    payload,
    call_id: row.callId,
    actor_type: parsed(leadActorType, row.actorType, 'system'),
    actor_user_id: row.actorUserId,
    actor_name: row.actorUserId ? (names.get(row.actorUserId) ?? null) : null,
    created_at: row.createdAt.toISOString(),
  };
}

export function toLink(row: Prisma.LeadGetPayload<object>, relation: LeadLink['relation']): LeadLink {
  return {
    id: row.id,
    relation,
    funnel_id: row.funnelId,
    stage_id: row.stageId,
    status: row.status,
    lost_reason: parsed(lostReason.nullable(), row.lostReason, null),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** C1 "Export CSV": the table's columns, names in place of ids. */
export const LEAD_CSV_COLUMNS = [
  'lead_id',
  'first_name',
  'last_name',
  'phone',
  'phone_type',
  'email',
  'company',
  'funnel',
  'stage',
  'list',
  'position',
  'status',
  'lost_reason',
  'owner',
  'consent_source',
  'consent_at',
  'interest_level',
  'value',
  'attempts',
  'touches',
  'last_outcome',
  'last_call_at',
  'next_action',
  'next_action_at',
  'stuck',
  'needs_review',
  'dial_paused',
  'dnc',
  'tags',
  'source',
  'entered_stage_at',
  'created_at',
] as const;

export function leadCsvHeader(): string {
  return `${LEAD_CSV_COLUMNS.join(',')}\r\n`;
}

export interface LeadCsvNames {
  funnels: ReadonlyMap<string, string>;
  stages: ReadonlyMap<string, string>;
  lists: ReadonlyMap<string, string>;
  owners: ReadonlyMap<string, string>;
}

export function leadCsvRow(lead: LeadSummary, names: LeadCsvNames): string {
  const c = lead.contact;
  const cells: Array<string | number | boolean | null> = [
    lead.id,
    c.first_name,
    c.last_name,
    c.phone,
    c.phone_type,
    c.email,
    c.company,
    names.funnels.get(lead.funnel_id) ?? lead.funnel_id,
    names.stages.get(lead.stage_id) ?? lead.stage_id,
    lead.list_id ? (names.lists.get(lead.list_id) ?? lead.list_id) : null,
    lead.position,
    lead.status,
    lead.lost_reason,
    lead.owner_user_id ? (names.owners.get(lead.owner_user_id) ?? null) : null,
    lead.consent_source,
    lead.consent_at,
    lead.interest_level,
    lead.value,
    lead.attempts,
    lead.touches,
    lead.last_outcome,
    lead.last_call_at,
    lead.next_action_type,
    lead.next_action_at,
    lead.stuck,
    lead.needs_review,
    lead.dial_paused,
    lead.dnc,
    lead.tags.join('; '),
    lead.source,
    lead.entered_stage_at,
    lead.created_at,
  ];
  return `${cells.map(csvCell).join(',')}\r\n`;
}

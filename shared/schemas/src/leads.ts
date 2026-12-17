import { z } from 'zod';
import { isoDateTime, paginationQuery, uuid } from './common.js';
import type { PlanTier } from './enums.js';

/*
 * Leads (CRM spec §5, ADR 0053): funnels and their stages. The shape rules of a funnel are
 * one pure function, `funnelProblems`, read by the API on every write and by the builder.
 */

export const FUNNEL_STAGES_MIN = 3;
export const FUNNEL_STAGES_MAX = 12;
export const STAGE_CAPTURE_FIELDS_MAX = 30;

export const funnelType = z.enum(['inbound', 'outbound']);
export type FunnelType = z.infer<typeof funnelType>;

export const funnelStatus = z.enum(['active', 'archived']);
export const stageType = z.enum(['open', 'won', 'lost']);
export type StageType = z.infer<typeof stageType>;

/** CRM §5.5's list plus `not_now`, which the spec's own hand-off rules name (ADR 0053 §7). */
export const lostReason = z.enum(['not_interested', 'not_now', 'no_budget', 'chose_competitor', 'unreachable', 'wrong_number', 'disqualified', 'dnc', 'other']);
export type LostReason = z.infer<typeof lostReason>;

export const callBehaviour = z.enum(['auto_call', 'task', 'stop', 'handoff']);
export const duplicatePolicy = z.enum(['skip', 'update_empty', 'overwrite', 'new_if_closed']);

/** Lower-case letters, digits and underscores: what a CSV column and the model's answer are matched on. */
const key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Use lower-case letters, digits and underscores, starting with a letter.');

const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

export const captureField = z
  .object({
    key,
    type: z.enum(['text', 'number', 'bool', 'date', 'enum']),
    description: z.string().trim().max(200).default(''),
    required_to_exit: z.boolean().default(false),
    enum: z.array(text(60)).max(20).optional(),
  })
  .refine((f) => f.type !== 'enum' || (f.enum?.length ?? 0) >= 2, { message: 'A choice field needs at least two choices.', path: ['enum'] });
export type CaptureField = z.infer<typeof captureField>;

/** One retry: so many minutes later, or the next morning the calling window opens. */
export const cadenceStep = z.union([z.number().int().min(1).max(30 * 24 * 60), z.literal('next_morning')]);
export const cadence = z.object({ retries: z.array(cadenceStep).max(9), max_attempts: z.number().int().min(1).max(10) });
export type Cadence = z.infer<typeof cadence>;

export const stuckPlaybook = z.object({
  action: z.enum(['retry_alternate', 'task', 'handoff', 'mark_lost', 'none']),
  alternate_approach: optionalText(200),
  task_template: optionalText(200),
  handoff_funnel_id: uuid.nullable().optional(),
  after_days: z.number().int().min(0).max(365).nullable().optional(),
});
export type StuckPlaybook = z.infer<typeof stuckPlaybook>;

/** "After {field} + X hours, unless the lead moved on: create a task, or move to a stage" (CRM §5.4). */
export const timeRule = z
  .object({
    field: key,
    after_hours: z.number().int().min(0).max(24 * 90),
    action: z.enum(['task', 'move']),
    task_template: optionalText(200),
    to_stage_key: key.nullable().optional(),
  })
  .refine((r) => r.action !== 'move' || !!r.to_stage_key, { message: 'Choose the stage to move to.', path: ['to_stage_key'] })
  .refine((r) => r.action !== 'task' || !!r.task_template, { message: 'Write the task.', path: ['task_template'] });
export type TimeRule = z.infer<typeof timeRule>;

/** What a stage is, without its identity or place: CRM §5.4. */
const stageFields = {
  name: text(30),
  description: optionalText(200),
  agent_goal: optionalText(400),
  exit_criterion: optionalText(400),
  capture_fields: z.array(captureField).max(STAGE_CAPTURE_FIELDS_MAX).default([]),
  must_not: optionalText(300),
  call_behaviour: callBehaviour.default('auto_call'),
  /** The funnel a `handoff` stage sends its leads to. Null = none chosen, and nothing is handed off. */
  handoff_funnel_id: uuid.nullable().optional(),
  task_template: optionalText(200),
  cadence_override: cadence.nullable().optional(),
  stuck_touches: z.number().int().min(1).max(20).nullable().optional(),
  stuck_days: z.number().int().min(1).max(365).nullable().optional(),
  stuck_playbook: stuckPlaybook.nullable().optional(),
  time_rule: timeRule.nullable().optional(),
  sla_days: z.number().int().min(1).max(365).nullable().optional(),
  alert_on_entry: z.boolean().default(false),
};

/** A stage as a template carries it: with its key and type, in order. */
export const templateStage = z.object({ key, type: stageType, ...stageFields });
export type TemplateStage = z.infer<typeof templateStage>;

export const funnelDefaultRules = z.object({
  cadence,
  stuck_touches: z.number().int().min(1).max(20),
  stuck_days: z.number().int().min(1).max(365),
});
export type FunnelDefaultRules = z.infer<typeof funnelDefaultRules>;

/** A row of the staff-managed catalogue (CRM §5.3), and the shape of a seed entry. */
export const funnelTemplate = z.object({
  id: key,
  name: text(60),
  description: z.string().trim().max(300).default(''),
  funnel_type: funnelType,
  stages: z.array(templateStage).min(FUNNEL_STAGES_MIN).max(FUNNEL_STAGES_MAX),
  default_rules: funnelDefaultRules,
  version: z.number().int().min(1),
});
export type FunnelTemplate = z.infer<typeof funnelTemplate>;

export const funnelTemplatesResponse = z.object({ templates: z.array(funnelTemplate) });
export type FunnelTemplatesResponse = z.infer<typeof funnelTemplatesResponse>;

export const stageResponse = z.object({
  id: uuid,
  key,
  type: stageType,
  position: z.number().int(),
  ...stageFields,
  /** Open and parked leads at this stage now: a stage holding any cannot be deleted. */
  lead_count: z.number().int(),
});
export type StageResponse = z.infer<typeof stageResponse>;

export const funnelHandoffRule = z.object({
  from_stage_id: uuid,
  lost_reasons: z.array(lostReason).max(9).default([]),
  after_days: z.number().int().min(0).max(365),
  to_funnel_id: uuid,
  to_stage_id: uuid.nullable().optional(),
});
export type FunnelHandoffRule = z.infer<typeof funnelHandoffRule>;

/** The window `funnelConversion` looks back over: the "Conv. 30d" of CRM §10 C1. */
export const FUNNEL_CONVERSION_DAYS = 30;

/** The funnel's outbound agent as the funnels list names it (CRM §10 C6: "agent Sophie v4"). */
export const funnelAgent = z.object({
  id: uuid,
  name: z.string(),
  /** The published version, which is the one that rings leads; the newest draft before the first publish. */
  version_no: z.number().int().nullable(),
  published: z.boolean(),
  /** The funnel `playbook_version` that version was written from; lower than the funnel's = republish. */
  playbook_version: z.number().int().nullable(),
});
export type FunnelAgent = z.infer<typeof funnelAgent>;

/**
 * Funnel conversion (CRM §5.9): of the leads that entered in the window, how many ever
 * reached Won. Counts travel with the percentage so the screen can say "5 of 45".
 */
export const funnelConversion = z.object({
  window_days: z.number().int(),
  entered: z.number().int(),
  won: z.number().int(),
  pct: z.number().int(),
});
export type FunnelConversion = z.infer<typeof funnelConversion>;

/** Null with no lead entered in the window: nothing to divide by is not 0 %. */
export function conversionOf(entered: number, won: number, windowDays: number = FUNNEL_CONVERSION_DAYS): FunnelConversion | null {
  if (entered <= 0) return null;
  const reached = Math.min(Math.max(won, 0), entered);
  return { window_days: windowDays, entered, won: reached, pct: Math.round((reached / entered) * 100) };
}

export const funnelResponse = z.object({
  id: uuid,
  name: z.string(),
  description: z.string().nullable(),
  template_id: z.string().nullable(),
  industry: z.string().nullable(),
  funnel_type: funnelType,
  is_default: z.boolean(),
  status: funnelStatus,
  entry_stage_id: uuid.nullable(),
  create_from_inbound: z.boolean(),
  auto_apply_threshold: z.number(),
  stuck_touches: z.number().int(),
  stuck_days: z.number().int(),
  handoff_rules: z.array(funnelHandoffRule),
  duplicate_policy: duplicatePolicy,
  agent_id: uuid.nullable(),
  /** Goes up with every stage change the agent's stage playbook is written from. */
  playbook_version: z.number().int(),
  /** Lists feeding the funnel, archived ones left out. */
  list_count: z.number().int(),
  /** Null until the funnel has an outbound agent. */
  agent: funnelAgent.nullable(),
  conversion: funnelConversion.nullable(),
  stages: z.array(stageResponse),
  created_at: isoDateTime,
  updated_at: isoDateTime,
});
export type FunnelResponse = z.infer<typeof funnelResponse>;

/**
 * What a plan allows in Leads (CRM §5.10, §11 "Leads stored"). Rides on the pack as
 * `pricingPack.leads`, beside `max_agents`, so staff set it where the other caps are (SA5 Packs).
 */
export const leadLimits = z.object({
  /** Active funnels. Archived ones are history and are not counted. */
  max_funnels: z.number().int().min(1),
  /** Won and Lost included, as in CRM §5.1's "3–12 stages". */
  max_stages_per_funnel: z.number().int().min(FUNNEL_STAGES_MIN).max(FUNNEL_STAGES_MAX),
  /** Distinct keys across the funnel: a field two stages share is one field of the card. */
  max_capture_fields_per_funnel: z.number().int().min(0),
  /** Stored leads of every status; deleted and merged ones are not counted. */
  max_leads: z.number().int().min(0),
  /** Automatic hand-offs: a funnel's rules, a stage's call behaviour, a stuck playbook. */
  handoff_rules: z.boolean(),
  time_rules: z.boolean(),
  /**
   * The integrations catalogue (Growth and above). Optional so a pack published before the
   * switch still parses; `resolveLeadLimits` fills it from the tier.
   */
  integrations: z.boolean().optional(),
});
export type LeadLimits = z.infer<typeof leadLimits>;

/**
 * CRM §5.10 and §11 as written, used for a tier whose pack carries no `leads` block: every
 * pricing version published before the block existed. Trial and Volume are not in the spec's
 * tables; Starter's and Pro's are a proposal (ADR 0053 §11).
 */
export const DEFAULT_LEAD_LIMITS: Record<PlanTier, LeadLimits> = {
  trial: { max_funnels: 1, max_stages_per_funnel: 8, max_capture_fields_per_funnel: 10, max_leads: 500, handoff_rules: false, time_rules: false, integrations: false },
  starter: { max_funnels: 1, max_stages_per_funnel: 8, max_capture_fields_per_funnel: 10, max_leads: 500, handoff_rules: false, time_rules: false, integrations: false },
  growth: { max_funnels: 2, max_stages_per_funnel: 10, max_capture_fields_per_funnel: 15, max_leads: 2_000, handoff_rules: true, time_rules: true, integrations: true },
  scale: { max_funnels: 5, max_stages_per_funnel: 12, max_capture_fields_per_funnel: 25, max_leads: 10_000, handoff_rules: true, time_rules: true, integrations: true },
  pro: { max_funnels: 10, max_stages_per_funnel: 12, max_capture_fields_per_funnel: 30, max_leads: 50_000, handoff_rules: true, time_rules: true, integrations: true },
  volume: { max_funnels: 10, max_stages_per_funnel: 12, max_capture_fields_per_funnel: 30, max_leads: 50_000, handoff_rules: true, time_rules: true, integrations: true },
};

export const funnelsResponse = z.object({
  funnels: z.array(funnelResponse),
  /** What the workspace's plan allows now, and how much of it is used: the builder reads both. */
  limits: leadLimits,
  usage: z.object({ funnels: z.number().int(), leads: z.number().int() }),
});
export type FunnelsResponse = z.infer<typeof funnelsResponse>;

export const createFunnelRequest = z.object({
  template_id: key,
  name: text(60).optional(),
  industry: z.string().trim().max(60).optional(),
});
export type CreateFunnelRequest = z.infer<typeof createFunnelRequest>;

export const updateFunnelRequest = z
  .object({
    name: text(60),
    description: z.string().trim().max(300).nullable(),
    /** Only `true`: a workspace always has a default, so one is replaced, never switched off. */
    is_default: z.literal(true),
    entry_stage_id: uuid,
    create_from_inbound: z.boolean(),
    auto_apply_threshold: z.number().min(0).max(1),
    stuck_touches: z.number().int().min(1).max(20),
    stuck_days: z.number().int().min(1).max(365),
    duplicate_policy: duplicatePolicy,
    handoff_rules: z.array(funnelHandoffRule).max(10),
  })
  .partial();
export type UpdateFunnelRequest = z.infer<typeof updateFunnelRequest>;

/** A new stage is always open: the won and lost stages come with the funnel and stay. */
export const createStageRequest = z.object({
  ...stageFields,
  /** The open stage it follows; left out, it goes after the last open stage. */
  after_stage_id: uuid.optional(),
});
export type CreateStageRequest = z.infer<typeof createStageRequest>;

/**
 * `type` is C6's "set type (one won, one lost)": an open stage takes over as the funnel's Won
 * or Lost stage and the stage that was becomes an open one. Refused once either has lead history.
 */
export const updateStageRequest = z.object({ ...stageFields, type: z.enum(['won', 'lost']) }).partial();
export type UpdateStageRequest = z.infer<typeof updateStageRequest>;

/** `move_to`: the open stage that takes the leads of a stage being deleted (C6 "move leads to…"). */
export const deleteStageQuery = z.object({ move_to: uuid.optional() });
export type DeleteStageQuery = z.infer<typeof deleteStageQuery>;

/** C6 "Preview agent playbook": the stage playbook as the funnel's stages write it today. */
export const funnelPlaybookResponse = z.object({
  funnel_id: uuid,
  playbook_version: z.number().int(),
  text: z.string(),
});
export type FunnelPlaybookResponse = z.infer<typeof funnelPlaybookResponse>;

/** Every open stage of the funnel, in its new order. Won and lost stay last. */
export const reorderStagesRequest = z.object({ stage_ids: z.array(uuid).min(1).max(FUNNEL_STAGES_MAX) });
export type ReorderStagesRequest = z.infer<typeof reorderStagesRequest>;

export type FunnelProblemKind =
  | 'too_few_stages'
  | 'too_many_stages'
  | 'no_open_stage'
  | 'won_stage_count'
  | 'lost_stage_count'
  | 'terminal_not_last'
  | 'duplicate_key'
  | 'goal_missing'
  | 'exit_criterion_missing'
  | 'duplicate_field_key';

export interface FunnelProblem {
  kind: FunnelProblemKind;
  /** The stage the problem is on, when it is on one. */
  stage_key?: string;
}

type ShapeStage = Pick<TemplateStage, 'key' | 'type' | 'agent_goal' | 'exit_criterion' | 'capture_fields'>;

/**
 * What is wrong with a funnel's stages, in order (CRM §5.1, §5.4). Empty = a funnel that can
 * be saved. Kinds, never sentences: the API and the builder each word them.
 */
export function funnelProblems(stages: readonly ShapeStage[]): FunnelProblem[] {
  const problems: FunnelProblem[] = [];
  if (stages.length < FUNNEL_STAGES_MIN) problems.push({ kind: 'too_few_stages' });
  if (stages.length > FUNNEL_STAGES_MAX) problems.push({ kind: 'too_many_stages' });
  if (!stages.some((s) => s.type === 'open')) problems.push({ kind: 'no_open_stage' });
  if (stages.filter((s) => s.type === 'won').length !== 1) problems.push({ kind: 'won_stage_count' });
  if (stages.filter((s) => s.type === 'lost').length !== 1) problems.push({ kind: 'lost_stage_count' });

  const lastOpen = stages.map((s) => s.type).lastIndexOf('open');
  if (stages.some((s, i) => s.type !== 'open' && i < lastOpen)) problems.push({ kind: 'terminal_not_last' });

  const seen = new Set<string>();
  for (const stage of stages) {
    if (seen.has(stage.key)) problems.push({ kind: 'duplicate_key', stage_key: stage.key });
    seen.add(stage.key);
    if (stage.type === 'open') {
      if (!stage.agent_goal?.trim()) problems.push({ kind: 'goal_missing', stage_key: stage.key });
      if (!stage.exit_criterion?.trim()) problems.push({ kind: 'exit_criterion_missing', stage_key: stage.key });
    }
    const fields = stage.capture_fields.map((f) => f.key);
    if (new Set(fields).size !== fields.length) problems.push({ kind: 'duplicate_field_key', stage_key: stage.key });
  }
  return problems;
}

export type FunnelLimitProblemKind = 'stages_over_plan' | 'fields_over_plan' | 'time_rule_not_in_plan' | 'handoff_not_in_plan';

export interface FunnelLimitProblem {
  kind: FunnelLimitProblemKind;
  stage_key?: string;
}

type LimitStage = Pick<TemplateStage, 'key' | 'capture_fields' | 'call_behaviour' | 'handoff_funnel_id' | 'stuck_playbook' | 'time_rule'>;

/** A funnel as the plan limits read it. */
export interface LimitedFunnel {
  stages: readonly LimitStage[];
  handoff_rules: readonly FunnelHandoffRule[];
}

/** Capture fields of a funnel, counted by distinct key (CRM §5.10 "per funnel"). */
export function funnelFieldCount(stages: readonly Pick<TemplateStage, 'capture_fields'>[]): number {
  return new Set(stages.flatMap((s) => s.capture_fields.map((f) => f.key))).size;
}

/** One text for one meaning: keys in order, and an unset key the same as a null one. */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== null && x !== undefined);
    return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/**
 * What a change to a funnel asks of the plan that the plan does not give (CRM §5.10). Only
 * growth is refused: a funnel already over a limit, after a downgrade or because its template
 * came that way, can still be edited, shrunk and saved. `before` is the funnel as stored.
 */
export function funnelLimitProblems(limits: LeadLimits, before: LimitedFunnel, after: LimitedFunnel): FunnelLimitProblem[] {
  const problems: FunnelLimitProblem[] = [];
  if (after.stages.length > limits.max_stages_per_funnel && after.stages.length > before.stages.length) problems.push({ kind: 'stages_over_plan' });

  const fields = funnelFieldCount(after.stages);
  if (fields > limits.max_capture_fields_per_funnel && fields > funnelFieldCount(before.stages)) problems.push({ kind: 'fields_over_plan' });

  const stored = new Map(before.stages.map((s) => [s.key, s]));
  for (const stage of after.stages) {
    const was = stored.get(stage.key);
    if (!limits.time_rules && stage.time_rule && !same(stage.time_rule, was?.time_rule)) problems.push({ kind: 'time_rule_not_in_plan', stage_key: stage.key });
    if (limits.handoff_rules) continue;
    const behaviour = stage.call_behaviour === 'handoff' && (was?.call_behaviour !== 'handoff' || (stage.handoff_funnel_id ?? null) !== (was.handoff_funnel_id ?? null));
    const playbook = stage.stuck_playbook?.action === 'handoff' && !same(stage.stuck_playbook, was?.stuck_playbook);
    if (behaviour || playbook) problems.push({ kind: 'handoff_not_in_plan', stage_key: stage.key });
  }
  if (!limits.handoff_rules && after.handoff_rules.some((rule) => !before.handoff_rules.some((old) => same(rule, old)))) problems.push({ kind: 'handoff_not_in_plan' });
  return problems;
}

/** "A required-to-exit field remains unknown after two touches" (CRM §5.7). */
export const STUCK_FIELD_TOUCHES = 2;

/** Why a lead is stuck. Only `missing_field` names a blocker; touches and days are how long, not what on. */
export type StuckVerdict = { reason: 'missing_field'; field: string } | { reason: 'touches' } | { reason: 'days'; days: number };

export interface StuckInput {
  stage: Pick<TemplateStage, 'type' | 'stuck_touches' | 'stuck_days' | 'capture_fields'>;
  /** The funnel's defaults, used where the stage sets none. */
  funnel: { stuck_touches: number; stuck_days: number };
  lead: { touches_in_stage: number; entered_stage_at: Date; fields: Readonly<Record<string, { value?: unknown } | undefined>> };
  now: Date;
}

const DAY_MS = 86_400_000;
const isUnknown = (field: { value?: unknown } | undefined): boolean => field?.value === undefined || field.value === null || field.value === '';

/**
 * Whether a lead at an open stage is stuck, and why (CRM §5.7): a required field still
 * unknown after two touches, then the stage's touches, then its days. The most specific
 * reason wins, because it is the one a person can act on. The rule about the same objection
 * in two calls needs the calls and is judged where they are read.
 */
export function stuckVerdict(input: StuckInput): StuckVerdict | null {
  const { stage, funnel, lead } = input;
  if (stage.type !== 'open') return null;
  if (lead.touches_in_stage >= STUCK_FIELD_TOUCHES) {
    const missing = stage.capture_fields.find((f) => f.required_to_exit && isUnknown(lead.fields[f.key]));
    if (missing) return { reason: 'missing_field', field: missing.key };
  }
  if (lead.touches_in_stage >= (stage.stuck_touches ?? funnel.stuck_touches)) return { reason: 'touches' };
  const days = Math.floor((input.now.getTime() - lead.entered_stage_at.getTime()) / DAY_MS);
  if (days >= (stage.stuck_days ?? funnel.stuck_days)) return { reason: 'days', days };
  return null;
}

/** `leads.stuck_blocker` for a verdict: set only when there is something specific the lead is stuck on. */
export function stuckBlocker(verdict: StuckVerdict): string | null {
  return verdict.reason === 'missing_field' ? `missing_field:${verdict.field}` : null;
}

const DEFAULT_STUCK_TASK = 'Personal call: {{lead_name}} is stuck at {{stage}}';

/**
 * A stuck playbook's task title: `{{lead_name}}`, `{{stage}}` and `{{blocker}}` filled, any
 * other placeholder dropped (CRM §5.7). `blocker` is empty when the lead is stuck on nothing
 * that can be named.
 */
export function stuckTaskTitle(template: string | null | undefined, facts: { lead_name: string; stage: string; blocker: string }): string {
  const value = (name: string): string => (name in facts ? facts[name as keyof typeof facts] : '');
  return (template?.trim() || DEFAULT_STUCK_TASK)
    // An empty name takes the joining word before it along: "stuck at Reached on {{blocker}}" must not end in "on".
    .replace(/(\s+(?:on|about|for|with|because of|due to))?\s*\{\{\s*(\w+)\s*\}\}/gi, (all: string, _join: string | undefined, name: string) => (value(name) ? all.replace(/\{\{[^}]*\}\}/, value(name)) : ''))
    .replace(/\s+/g, ' ')
    .replace(/\s*[:(,-]\s*$/, '')
    .trim()
    .slice(0, 200);
}

/** A key for a new stage from its name, kept apart from the keys the funnel already has. */
export function stageKeyFor(name: string, taken: ReadonlySet<string>): string {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^[^a-z]+|_+$/g, '')
      .slice(0, 32) || 'stage';
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}_${n}`)) n += 1;
  return `${base}_${n}`;
}

/*
 * Leads (CRM §13 "Leads", screens C1 and C2). A lead is one person's way through one funnel;
 * the person is a `contacts` row keyed by phone. Nothing here dials: a lead is created, read,
 * edited and moved by hand, and the dialer and the post-call processor come later.
 */

export const LEADS_BULK_MAX = 500;
export const LEAD_TAGS_MAX = 20;
export const LEAD_FIELDS_MAX = 30;
export const LEADS_EXPORT_MAX_ROWS = 10_000;
export const LEAD_TIMELINE_MAX = 100;

/** `lost` = a person decided; `unreachable` and `bad_number` are parked (ADR 0053 §7). */
export const leadStatus = z.enum(['open', 'won', 'lost', 'unreachable', 'bad_number']);
export type LeadStatus = z.infer<typeof leadStatus>;

/** CRM §6.2. `none` = never dialled (the card's "No consent" chip). */
/** `call` is consent heard on a call of ours and confirmed by a member (ADR 0053 §18); it is never typed. */
export const consentSource = z.enum(['web_form', 'phone_optin', 'written', 'existing_customer', 'other', 'call', 'none']);
export type ConsentSource = z.infer<typeof consentSource>;
/** What a person may state when they create a lead or record consent by hand. */
export const typedConsentSource = consentSource.exclude(['call']);

export const leadActivityType = z.enum(['import', 'rule', 'dial', 'call', 'stage', 'field_update', 'note', 'task', 'dnc', 'handoff', 'stuck', 'merge', 'consent']);
export type LeadActivityType = z.infer<typeof leadActivityType>;

export const leadActorType = z.enum(['ai', 'user', 'system']);
export const leadNextAction = z.enum(['dial', 'task', 'none', 'handoff']);
export const leadPhoneType = z.enum(['mobile', 'landline', 'other']);

/** Where a card field's value came from (C2 "each shows origin CSV / call n / manual"). */
export const leadFieldOrigin = z.enum(['csv', 'call', 'manual']);
export const leadFieldScalar = z.union([z.string().max(2000), z.number().finite(), z.boolean()]);

/** One stored card field: `leads.fields_json[key]`. */
export const leadField = z.object({
  value: leadFieldScalar.nullable(),
  origin: leadFieldOrigin,
  /** The model's confidence for a value read from a call; null for a typed one. */
  confidence: z.number().min(0).max(1).nullable().default(null),
  /** False = applied below the auto-apply threshold (CRM §5.6 #4): shown "unconfirmed". */
  confirmed: z.boolean().default(true),
  call_id: z.string().nullable().default(null),
  updated_at: isoDateTime,
});
export type LeadField = z.infer<typeof leadField>;

/** A card field's key: what a CSV header and a stage's capture field are matched on. */
export const leadFieldKey = key;

export const leadContact = z.object({
  id: uuid,
  /** E.164, or masked (`+1••••••••23`) for a viewer (CRM §10 C1). */
  phone: z.string(),
  phone_masked: z.boolean(),
  phone_type: leadPhoneType.nullable(),
  email: z.string().nullable(),
  first_name: z.string().nullable(),
  last_name: z.string().nullable(),
  company: z.string().nullable(),
  timezone: z.string().nullable(),
  language: z.string().nullable(),
});
export type LeadContact = z.infer<typeof leadContact>;

/** A lead as the board and the table show it. */
export const leadSummary = z.object({
  id: uuid,
  contact: leadContact,
  funnel_id: uuid,
  stage_id: uuid,
  list_id: uuid.nullable(),
  position: z.number().int().nullable(),
  owner_user_id: uuid.nullable(),
  source: z.string().nullable(),
  consent_source: consentSource,
  consent_at: isoDateTime.nullable(),
  /** True while a consent suggestion from a call waits for a member. */
  consent_suggested: z.boolean().default(false),
  interest_level: z.number().int().min(1).max(5).nullable(),
  status: leadStatus,
  lost_reason: lostReason.nullable(),
  value: z.number().nullable(),
  stuck: z.boolean(),
  stuck_since: isoDateTime.nullable(),
  needs_review: z.boolean(),
  dial_paused: z.boolean(),
  /** A manual move holds the AI's moves until the next touch (CRM §5.5). */
  manual_hold: z.boolean(),
  attempts: z.number().int(),
  touches: z.number().int(),
  touches_in_stage: z.number().int(),
  entered_stage_at: isoDateTime,
  last_outcome: z.string().nullable(),
  last_call_at: isoDateTime.nullable(),
  next_action_type: leadNextAction,
  next_action_at: isoDateTime.nullable(),
  tags: z.array(z.string()),
  /** Re-entry or hand-off: the lead this person had before ("Prev: Lost" chip). */
  previous_lead_id: uuid.nullable(),
  /** The phone is on the workspace's do-not-call list: never dialled, never handed off. */
  dnc: z.boolean(),
  created_at: isoDateTime,
  updated_at: isoDateTime,
});
export type LeadSummary = z.infer<typeof leadSummary>;

export const leadTimelineItem = z.object({
  id: uuid,
  /** The lead the entry was written on: this one, or a duplicate merged into it. */
  lead_id: uuid,
  type: leadActivityType,
  payload: z.record(z.unknown()).nullable(),
  call_id: z.string().nullable(),
  actor_type: leadActorType,
  actor_user_id: uuid.nullable(),
  /** Co-members only: someone who has left reads as null. */
  actor_name: z.string().nullable(),
  created_at: isoDateTime,
});
export type LeadTimelineItem = z.infer<typeof leadTimelineItem>;

/** The lead before this one (`previous`) and the leads made from it (`next`), across funnels. */
export const leadLink = z.object({
  id: uuid,
  relation: z.enum(['previous', 'next']),
  funnel_id: uuid,
  stage_id: uuid,
  status: leadStatus,
  lost_reason: lostReason.nullable(),
  updated_at: isoDateTime,
});
export type LeadLink = z.infer<typeof leadLink>;

/** C2: the card, its fields with their origins, the linked leads and the newest timeline entries. */
/** A way a person can have agreed to be called: every consent source but `none`. */
export const grantedConsentSource = consentSource.exclude(['none']);
export type GrantedConsentSource = z.infer<typeof grantedConsentSource>;

/** The consent a lead holds now: its newest grant. History stays in `consent_records`. */
export const leadConsent = z.object({
  source: grantedConsentSource,
  /** Who agreed. Null for consent given with the lead's creation or carried by a hand-off. */
  given_by: z.string().nullable(),
  given_at: isoDateTime.nullable(),
  evidence: z.string().nullable(),
  recorded_by_user_id: uuid.nullable(),
  /** Co-members only: someone who has left reads as null. */
  recorded_by_name: z.string().nullable(),
  recorded_at: isoDateTime,
});
export type LeadConsent = z.infer<typeof leadConsent>;

export const CONSENT_SUGGESTION_DAYS = 30;
export const consentSuggestionStatus = z.enum(['pending', 'confirmed', 'rejected', 'cancelled', 'expired']);

/**
 * Consent the after-call read heard on a call of ours (ADR 0053 §18). A suggestion grants
 * nothing: a member confirms it, and only that writes a consent record.
 */
export const consentSuggestion = z.object({
  id: uuid,
  call_id: z.string(),
  /** When the call ended. */
  call_at: isoDateTime,
  /** The line the caller answered. Null when they offered consent unasked. */
  agent_question: z.string().nullable(),
  /** The caller's own words, as transcribed. */
  caller_words: z.string(),
  /** The number that was on the call; masked for a viewer. */
  caller_number: z.string().nullable(),
  expires_at: isoDateTime,
  created_at: isoDateTime,
});
export type ConsentSuggestion = z.infer<typeof consentSuggestion>;

export const rejectConsentSuggestionRequest = z.object({ reason: z.string().trim().max(300).optional() }).strict();
export type RejectConsentSuggestionRequest = z.infer<typeof rejectConsentSuggestionRequest>;

export const leadDetail = leadSummary.extend({
  /** Null while `consent_source` is `none`. */
  consent: leadConsent.nullable().default(null),
  /** A suggestion waiting for a member. Null when there is none. */
  consent_suggestion: consentSuggestion.nullable().default(null),
  fields: z.record(leadField),
  links: z.array(leadLink),
  /** Newest first, at most `LEAD_TIMELINE_MAX`, merged duplicates' entries included. */
  timeline: z.array(leadTimelineItem),
});
export type LeadDetail = z.infer<typeof leadDetail>;

const queryFlag = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

export const leadSort = z.enum(['created_at', 'entered_stage_at']);
export type LeadSort = z.infer<typeof leadSort>;

/** The C1 filters: what the table, the board and the export have in common. */
export const leadFilters = z.object({
  funnel_id: uuid.optional(),
  stage_id: uuid.optional(),
  list_id: uuid.optional(),
  status: leadStatus.optional(),
  /** `leads.last_outcome`, as the dialer writes it. */
  outcome: z.string().trim().min(1).max(40).optional(),
  stuck: queryFlag,
  needs_review: queryFlag,
  /** `yes` = a consent source on the lead; `no` = none, never dialled. */
  consent: z.enum(['yes', 'no']).optional(),
  /** A member's user id, `me`, or `none` for unassigned. */
  owner: z.union([uuid, z.enum(['me', 'none'])]).optional(),
  tag: z.string().trim().min(1).max(40).optional(),
  /** ISO 8601 bounds, inclusive `from`, exclusive `to`. */
  created_from: isoDateTime.optional(),
  created_to: isoDateTime.optional(),
  last_call_from: isoDateTime.optional(),
  last_call_to: isoDateTime.optional(),
  /** Name, company, email or phone digits. A viewer's search never matches on the phone. */
  q: z.string().trim().min(1).max(100).optional(),
});
export type LeadFilters = z.infer<typeof leadFilters>;

const sortOrderField = z.enum(['asc', 'desc']);

/** GET /leads — a §16 page with `total`. */
export const leadsQuery = paginationQuery.merge(leadFilters).extend({
  sort: leadSort.default('created_at'),
  order: sortOrderField.default('desc'),
});
export type LeadsQuery = z.infer<typeof leadsQuery>;

export const leadsPage = z.object({
  items: z.array(leadSummary),
  next_cursor: z.string().nullable(),
  total: z.number().int(),
});
export type LeadsPage = z.infer<typeof leadsPage>;

/**
 * GET /leads/board — the C1 board: one column per live stage of a funnel (the default funnel
 * when none is named), each with its count and first cards. A column's next cards are
 * `GET /leads?funnel_id=&stage_id=&cursor=<next_cursor>` with the same filters and sort.
 */
export const leadsBoardQuery = leadFilters.omit({ stage_id: true }).extend({
  per_stage: z.coerce.number().int().min(1).max(100).default(25),
  sort: leadSort.default('created_at'),
  order: sortOrderField.default('desc'),
});
export type LeadsBoardQuery = z.infer<typeof leadsBoardQuery>;

export const leadsBoardColumn = z.object({
  stage_id: uuid,
  count: z.number().int(),
  leads: z.array(leadSummary),
  next_cursor: z.string().nullable(),
});

export const leadsBoardResponse = z.object({
  funnel_id: uuid,
  total: z.number().int(),
  columns: z.array(leadsBoardColumn),
});
export type LeadsBoardResponse = z.infer<typeof leadsBoardResponse>;

const name80 = z.string().trim().min(1).max(80);
const tag = z.string().trim().min(1).max(40);
const fieldsPatch = z.record(leadFieldKey, leadFieldScalar.nullable()).refine((f) => Object.keys(f).length <= LEAD_FIELDS_MAX, { message: `At most ${LEAD_FIELDS_MAX} fields.` });

/**
 * POST /leads — C1 "+ Lead": the §6.2 fields, the funnel (default funnel when left out) and
 * the stage (the funnel's entry stage when left out). Without a consent source the lead is
 * kept but never dialled.
 */
export const createLeadRequest = z
  .object({
    phone: z.string().trim().min(3).max(40),
    first_name: name80.optional(),
    last_name: name80.optional(),
    /** Split on the first space when first and last name are not given. */
    full_name: z.string().trim().min(1).max(160).optional(),
    email: z.string().trim().email().max(254).optional(),
    company: z.string().trim().min(1).max(120).optional(),
    source: z.string().trim().min(1).max(120).optional(),
    consent_source: typedConsentSource.default('none'),
    consent_at: isoDateTime.optional(),
    /** What the person agreed to and where, kept on the consent record. */
    consent_evidence: z.string().trim().min(1).max(500).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    language: z.string().trim().min(2).max(20).optional(),
    /** CRM §6.2 "Interest / product / notes": kept as the card field `notes`. */
    notes: z.string().trim().min(1).max(2000).optional(),
    funnel_id: uuid.optional(),
    stage_id: uuid.optional(),
    owner_user_id: uuid.optional(),
    tags: z.array(tag).max(LEAD_TAGS_MAX).optional(),
    fields: fieldsPatch.optional(),
  })
  .refine((b) => b.consent_source !== 'none' || (b.consent_at === undefined && b.consent_evidence === undefined), {
    message: 'Choose how this person agreed to be called.',
    path: ['consent_source'],
  });
export type CreateLeadRequest = z.infer<typeof createLeadRequest>;

/** PATCH /leads/:id — C1/C2 edits. Contact fields are the person's and show on every lead of theirs. `null` clears. */
export const updateLeadRequest = z
  .object({
    first_name: name80.nullable(),
    last_name: name80.nullable(),
    email: z.string().trim().email().max(254).nullable(),
    company: z.string().trim().min(1).max(120).nullable(),
    timezone: z.string().trim().min(1).max(64).nullable(),
    language: z.string().trim().min(2).max(20).nullable(),
    source: z.string().trim().min(1).max(120).nullable(),
    owner_user_id: uuid.nullable(),
    /** The whole set; `POST /leads/bulk` `add_tag` adds one. */
    tags: z.array(tag).max(LEAD_TAGS_MAX),
    dial_paused: z.boolean(),
    interest_level: z.number().int().min(1).max(5).nullable(),
    value: z.number().min(0).max(1_000_000_000).nullable(),
    /** Card fields set by hand: origin `manual`, confirmed. `null` removes the field. */
    fields: fieldsPatch,
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change.' });
export type UpdateLeadRequest = z.infer<typeof updateLeadRequest>;

/**
 * PATCH /leads/:id/stage — a manual move (drag, "Advance", "Mark lost"). A move back needs a
 * `reason`; a move to Lost needs a `lost_reason` (CRM §5.5, C1). Logged as `manual`; holds
 * the AI's moves until the next touch.
 */
export const moveLeadStageRequest = z.object({
  to_stage_id: uuid,
  note: z.string().trim().min(1).max(500).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  lost_reason: lostReason.optional(),
  /** Won only: what the deal was worth. */
  value: z.number().min(0).max(1_000_000_000).optional(),
});
export type MoveLeadStageRequest = z.infer<typeof moveLeadStageRequest>;

export const leadNoteRequest = z.object({ text: z.string().trim().min(1).max(2000) });
export type LeadNoteRequest = z.infer<typeof leadNoteRequest>;

/** POST /leads/:id/handoff — a new lead for the same person in another funnel (CRM §5.5). */
export const leadHandoffRequest = z.object({
  funnel_id: uuid,
  /** An open stage of that funnel; its entry stage when left out. */
  stage_id: uuid.optional(),
  note: z.string().trim().min(1).max(500).optional(),
});
export type LeadHandoffRequest = z.infer<typeof leadHandoffRequest>;

export const leadDncRequest = z.object({ reason: z.string().trim().min(1).max(200).optional() });
export type LeadDncRequest = z.infer<typeof leadDncRequest>;

export const LEAD_CONSENT_EVIDENCE_MAX = 500;

/**
 * POST /leads/:id/consent — calling consent recorded on a lead that exists: who agreed, when,
 * how, and what they agreed to. It is this lead's alone, and it places no call.
 */
export const recordLeadConsentRequest = z.object({
  source: typedConsentSource.exclude(['none']),
  given_by: z.string().trim().min(1).max(160),
  /** When the person agreed. Never later than now (the service's clock). */
  given_at: isoDateTime,
  evidence: z.string().trim().min(1).max(LEAD_CONSENT_EVIDENCE_MAX),
});
export type RecordLeadConsentRequest = z.infer<typeof recordLeadConsentRequest>;

/** POST /leads/:id/consent/withdraw — a `withdrawn` record; the lead reads "none" again. */
export const withdrawLeadConsentRequest = z.object({ reason: z.string().trim().min(1).max(LEAD_CONSENT_EVIDENCE_MAX).optional() });
export type WithdrawLeadConsentRequest = z.infer<typeof withdrawLeadConsentRequest>;

/** POST /leads/:id/merge — the duplicate `from_lead_id` is folded into this lead, in the same funnel. */
export const leadMergeRequest = z.object({ from_lead_id: uuid });
export type LeadMergeRequest = z.infer<typeof leadMergeRequest>;

const bulkIds = z.array(uuid).min(1).max(LEADS_BULK_MAX);

/** POST /leads/bulk — C1 bulk actions. Each lead is judged as its single route would judge it. */
export const leadsBulkRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('move_stage'), ids: bulkIds, to_stage_id: uuid, reason: z.string().trim().min(1).max(500).optional(), lost_reason: lostReason.optional(), note: z.string().trim().min(1).max(500).optional() }),
  z.object({ action: z.literal('assign_owner'), ids: bulkIds, owner_user_id: uuid.nullable() }),
  z.object({ action: z.literal('mark_dnc'), ids: bulkIds, reason: z.string().trim().min(1).max(200).optional() }),
  z.object({ action: z.literal('pause_dialing'), ids: bulkIds }),
  z.object({ action: z.literal('resume_dialing'), ids: bulkIds }),
  z.object({ action: z.literal('handoff'), ids: bulkIds, funnel_id: uuid, stage_id: uuid.optional() }),
  z.object({ action: z.literal('add_tag'), ids: bulkIds, tag }),
  /** Owner and admin only. */
  z.object({ action: z.literal('delete'), ids: bulkIds }),
]);
export type LeadsBulkRequest = z.infer<typeof leadsBulkRequest>;
export type LeadsBulkAction = LeadsBulkRequest['action'];

export const leadsBulkResponse = z.object({
  /** Leads the action changed. A lead already in the asked-for state is neither. */
  updated: z.number().int(),
  /** Leads left as they were, each with the code its single route would have answered. */
  skipped: z.array(z.object({ id: uuid, code: z.string(), message: z.string() })),
});
export type LeadsBulkResponse = z.infer<typeof leadsBulkResponse>;

/** POST /leads/export — the C1 table as CSV: the filters, or the selected `ids`. */
export const leadsExportRequest = leadFilters.extend({
  ids: z.array(uuid).max(LEADS_BULK_MAX).optional(),
  sort: leadSort.default('created_at'),
  order: sortOrderField.default('desc'),
});
export type LeadsExportRequest = z.infer<typeof leadsExportRequest>;

export type StageMoveProblem = 'other_funnel' | 'stage_deleted' | 'reason_required' | 'lost_reason_required';

interface MoveStage {
  funnel_id: string;
  type: StageType;
  position: number;
  deleted: boolean;
}

/**
 * Whether a manual move is allowed, and the status it leaves the lead in (CRM §5.5, C1).
 * A move back (to an earlier stage, Lost → Won included) needs a reason; a move to Lost a lost
 * reason. Won and Lost set the status; a move from either to an open stage reopens the lead; a
 * parked lead moved between open stages stays parked. Pure: the API and the board ask it.
 */
export function stageMove(
  current: { status: LeadStatus; stage: MoveStage },
  to: MoveStage,
  input: { reason?: string | null; lost_reason?: LostReason | null },
): { ok: true; status: LeadStatus; backward: boolean } | { ok: false; problem: StageMoveProblem } {
  if (to.funnel_id !== current.stage.funnel_id) return { ok: false, problem: 'other_funnel' };
  if (to.deleted) return { ok: false, problem: 'stage_deleted' };
  const backward = to.position < current.stage.position;
  if (backward && !input.reason?.trim()) return { ok: false, problem: 'reason_required' };
  if (to.type === 'lost' && !input.lost_reason) return { ok: false, problem: 'lost_reason_required' };
  const status: LeadStatus =
    to.type === 'won' ? 'won' : to.type === 'lost' ? 'lost' : current.status === 'won' || current.status === 'lost' ? 'open' : current.status;
  return { ok: true, status, backward };
}

/** First and last name from a full name: the first word, then the rest. */
export function splitFullName(full: string): { first_name: string; last_name: string | null } {
  const words = full.trim().split(/\s+/);
  return { first_name: words[0]!.slice(0, 80), last_name: words.length > 1 ? words.slice(1).join(' ').slice(0, 80) : null };
}

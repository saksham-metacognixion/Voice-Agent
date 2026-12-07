import { z } from 'zod';
import { isoDateTime, uuid } from './common.js';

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
  stages: z.array(stageResponse),
  created_at: isoDateTime,
  updated_at: isoDateTime,
});
export type FunnelResponse = z.infer<typeof funnelResponse>;

export const funnelsResponse = z.object({ funnels: z.array(funnelResponse) });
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

export const updateStageRequest = z.object(stageFields).partial();
export type UpdateStageRequest = z.infer<typeof updateStageRequest>;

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

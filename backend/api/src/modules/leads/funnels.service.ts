import { Injectable } from '@nestjs/common';
import { Prisma, isUniqueViolation, withWorkspace } from '@portal/db';
import {
  FUNNEL_CONVERSION_DAYS,
  type FieldError,
  type FunnelAgent,
  type FunnelConversion,
  type FunnelPlaybookResponse,
  type FunnelLimitProblem,
  type FunnelProblem,
  type FunnelResponse,
  type FunnelTemplate,
  type FunnelTemplatesResponse,
  type FunnelsResponse,
  type LeadLimits,
  type LimitedFunnel,
  type StageResponse,
  type TemplateStage,
  cadence,
  captureField,
  conversionOf,
  createFunnelRequest,
  createStageRequest,
  deleteStageQuery,
  duplicatePolicy,
  funnelHandoffRule,
  funnelLimitProblems,
  funnelProblems,
  funnelTemplate,
  funnelType,
  reorderStagesRequest,
  stageKeyFor,
  stuckPlaybook,
  timeRule,
  updateFunnelRequest,
  updateStageRequest,
  uuid,
} from '@portal/schemas';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';
import { EventsService } from '../events';
import { stagePlaybook } from '../prompting/stage-playbook';
import { assertLeadsEnabled } from './leads-flag';

type Db = Prisma.TransactionClient;
type StageRow = Prisma.StageGetPayload<object>;
type FunnelRow = Prisma.FunnelGetPayload<{ include: { stages: true } }>;

/** What a funnel's answer carries beyond its own row, read once for every funnel asked about. */
interface FunnelFacts {
  /** Open and parked leads per stage. */
  stageLeads: Map<string, number>;
  lists: Map<string, number>;
  agents: Map<string, FunnelAgent>;
  conversion: Map<string, FunnelConversion>;
}

/** The template a workspace's first funnel is made from (CRM §5.1). */
export const DEFAULT_FUNNEL_TEMPLATE = 'inbound_lead';

/** Open and parked leads hold a stage and a funnel; won, lost and deleted ones do not. */
/**
 * The most leads a deleted stage hands to another in one request: the move, a history row and
 * a timeline row each, in one transaction that has to finish inside its timeout.
 */
const STAGE_MOVE_MAX = 5_000;
const STAGE_MOVE_CHUNK = 1_000;
const STAGE_MOVE_TIMEOUT_MS = 30_000;

const LIVE_LEAD = { status: { in: ['open', 'unreachable', 'bad_number'] as Array<'open' | 'unreachable' | 'bad_number'> }, deletedAt: null };

/** What "Leads stored" counts (CRM §11): every lead that still exists, closed ones too. Deleted and merged ones are gone. */
export const STORED_LEAD = { deletedAt: null };

/** The stage fields the agent's stage playbook is written from: changing one means a republish. */
const PLAYBOOK_FIELDS = ['name', 'agent_goal', 'exit_criterion', 'capture_fields', 'must_not'] as const;

const PROBLEM_MESSAGES: Record<FunnelProblem['kind'], string> = {
  too_few_stages: 'A funnel needs at least 3 stages.',
  too_many_stages: 'A funnel can have at most 12 stages.',
  no_open_stage: 'A funnel needs at least one stage before Won and Lost.',
  won_stage_count: 'A funnel has exactly one Won stage.',
  lost_stage_count: 'A funnel has exactly one Lost stage.',
  terminal_not_last: 'Won and Lost come after every other stage.',
  duplicate_key: 'Two stages have the same key.',
  goal_missing: 'Write the goal for the agent at this stage.',
  exit_criterion_missing: 'Write what moves a lead out of this stage.',
  duplicate_field_key: 'Two fields of this stage have the same key.',
};

/** Where the plan refused, and in which words (CRM §5.10). */
function limitRefusal(problem: FunnelLimitProblem, limits: LeadLimits): { field: string; message: string } {
  const stage = problem.stage_key ? `stages.${problem.stage_key}` : null;
  switch (problem.kind) {
    case 'stages_over_plan':
      return { field: 'stages', message: `Your plan allows ${limits.max_stages_per_funnel} stages in a funnel, Won and Lost included.` };
    case 'fields_over_plan':
      return { field: stage ?? 'capture_fields', message: `Your plan allows ${limits.max_capture_fields_per_funnel} capture fields in a funnel.` };
    case 'time_rule_not_in_plan':
      return { field: stage ?? 'time_rule', message: 'Time rules are not part of your plan.' };
    case 'handoff_not_in_plan':
      return { field: stage ?? 'handoff_rules', message: 'Automatic hand-offs to another funnel are not part of your plan.' };
  }
}

function parsed<S extends z.ZodTypeAny>(schema: S, value: unknown, fallback: z.output<S>): z.output<S> {
  const result = schema.safeParse(value);
  return result.success ? result.data : fallback;
}

/** A stored stage as the shape rules and the response read it. Unreadable JSON reads as unset. */
function stageShape(row: StageRow): TemplateStage {
  return {
    key: row.key,
    type: row.type,
    name: row.name,
    description: row.description,
    agent_goal: row.agentGoal,
    exit_criterion: row.exitCriterion,
    capture_fields: parsed(z.array(captureField), row.captureFieldsJson, []),
    must_not: row.mustNot,
    call_behaviour: row.callBehaviour as TemplateStage['call_behaviour'],
    handoff_funnel_id: row.handoffFunnelId,
    task_template: row.taskTemplate,
    cadence_override: parsed(cadence.nullable(), row.cadenceOverrideJson ?? null, null),
    stuck_touches: row.stuckTouches,
    stuck_days: row.stuckDays,
    stuck_playbook: parsed(stuckPlaybook.nullable(), row.stuckPlaybookJson ?? null, null),
    time_rule: parsed(timeRule.nullable(), row.timeRuleJson ?? null, null),
    sla_days: row.slaDays,
    alert_on_entry: row.alertOnEntry,
  };
}

/** A stored funnel as the plan limits read it. */
function limited(funnel: FunnelRow): LimitedFunnel {
  return { stages: funnel.stages.map(stageShape), handoff_rules: parsed(z.array(funnelHandoffRule), funnel.handoffRulesJson, []) };
}

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;
const nullableJson = (value: unknown) => (value == null ? Prisma.DbNull : json(value));

function stageData(stage: Omit<TemplateStage, 'key' | 'type'>) {
  return {
    name: stage.name,
    description: stage.description ?? null,
    agentGoal: stage.agent_goal ?? null,
    exitCriterion: stage.exit_criterion ?? null,
    captureFieldsJson: json(stage.capture_fields),
    mustNot: stage.must_not ?? null,
    callBehaviour: stage.call_behaviour,
    // Kept only while the stage hands off: another behaviour has no use for a target.
    handoffFunnelId: stage.call_behaviour === 'handoff' ? (stage.handoff_funnel_id ?? null) : null,
    taskTemplate: stage.task_template ?? null,
    cadenceOverrideJson: nullableJson(stage.cadence_override),
    stuckTouches: stage.stuck_touches ?? null,
    stuckDays: stage.stuck_days ?? null,
    stuckPlaybookJson: nullableJson(stage.stuck_playbook),
    timeRuleJson: nullableJson(stage.time_rule),
    slaDays: stage.sla_days ?? null,
    alertOnEntry: stage.alert_on_entry,
  };
}

function templateFromRow(row: Prisma.FunnelTemplateGetPayload<object>): FunnelTemplate | null {
  const result = funnelTemplate.safeParse({
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    funnel_type: row.funnelType,
    stages: row.stagesJson,
    default_rules: row.defaultRulesJson,
    version: row.version,
  });
  return result.success ? result.data : null;
}

/** Refuses a change that grows the funnel past the plan; shrinking and plain edits always pass. */
function assertWithinPlan(limits: LeadLimits, before: LimitedFunnel, after: LimitedFunnel): void {
  const problems = funnelLimitProblems(limits, before, after);
  if (problems.length === 0) return;
  const fields: FieldError[] = problems.map((p) => limitRefusal(p, limits));
  throw new AppError('PLAN_LIMIT', fields[0]!.message, fields);
}

function assertValidShape(stages: readonly TemplateStage[]): void {
  const problems = funnelProblems(stages);
  if (problems.length === 0) return;
  const fields: FieldError[] = problems.map((p) => ({ field: p.stage_key ? `stages.${p.stage_key}` : 'stages', message: PROBLEM_MESSAGES[p.kind] }));
  throw new AppError('VALIDATION_FAILED', fields[0]!.message, fields);
}

/**
 * Funnels and their stages (CRM §5, ADR 0053). Any member reads; owners and admins change
 * them. Every write re-checks the whole funnel with `funnelProblems`.
 */
@Injectable()
export class FunnelsService {
  constructor(
    private readonly config: PlatformConfigService,
    private readonly events: EventsService,
  ) {}

  private assertEnabled(ctx: WorkspaceContext): Promise<void> {
    return assertLeadsEnabled(this.config, ctx);
  }

  async templates(ctx: WorkspaceContext): Promise<FunnelTemplatesResponse> {
    await this.assertEnabled(ctx);
    const rows = await withWorkspace(ctx, (db) => db.funnelTemplate.findMany({ where: { active: true }, orderBy: { createdAt: 'asc' } }));
    return { templates: rows.map(templateFromRow).filter((t): t is FunnelTemplate => t !== null) };
  }

  async list(ctx: WorkspaceContext): Promise<FunnelsResponse> {
    await this.assertEnabled(ctx);
    await this.ensureDefault(ctx);
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    return withWorkspace(ctx, async (db) => {
      const rows = await db.funnel.findMany({ where: { tenantId: ctx.workspaceId }, include: { stages: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
      const facts = await this.facts(db, ctx.workspaceId, rows);
      const leads = await db.lead.count({ where: { tenantId: ctx.workspaceId, ...STORED_LEAD } });
      return { funnels: rows.map((row) => this.toResponse(row, facts)), limits, usage: { funnels: rows.filter((f) => f.status === 'active').length, leads } };
    });
  }

  async get(ctx: WorkspaceContext, id: string): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    return withWorkspace(ctx, async (db) => {
      const row = await this.load(db, ctx, id);
      return this.toResponse(row, await this.facts(db, ctx.workspaceId, [row]));
    });
  }

  async create(ctx: WorkspaceContext, body: unknown): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const input = createFunnelRequest.parse(body ?? {});
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    const id = await withWorkspace(ctx, async (db) => {
      // Two creates at once would both count one funnel short of the limit.
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'funnels:' + ctx.workspaceId}))`;
      const active = await db.funnel.count({ where: { tenantId: ctx.workspaceId, status: 'active' } });
      if (active >= limits.max_funnels) {
        const message = `Your plan allows ${limits.max_funnels} ${limits.max_funnels === 1 ? 'funnel' : 'funnels'}. Archive one, or move to a larger plan.`;
        throw new AppError('PLAN_LIMIT', message, [{ field: 'template_id', message }]);
      }
      return this.createFromTemplate(db, ctx, input.template_id, { name: input.name, industry: input.industry }, limits);
    });
    return this.get(ctx, id);
  }

  async update(ctx: WorkspaceContext, id: string, body: unknown): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const input = updateFunnelRequest.parse(body ?? {});
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    await withWorkspace(ctx, async (db) => {
      const funnel = await this.loadActive(db, ctx, id);
      if (input.handoff_rules) {
        const before = limited(funnel);
        assertWithinPlan(limits, before, { ...before, handoff_rules: input.handoff_rules });
      }
      if (input.entry_stage_id && !funnel.stages.some((s) => s.id === input.entry_stage_id && s.type === 'open')) {
        throw new AppError('VALIDATION_FAILED', 'Leads enter at one of this funnel’s open stages.', [{ field: 'entry_stage_id', message: 'Choose an open stage of this funnel.' }]);
      }
      if (input.handoff_rules) await this.assertHandoffRules(db, ctx, funnel, input.handoff_rules);
      // The other default goes first: the index allows one default per workspace at any moment.
      if (input.is_default && !funnel.isDefault) await db.funnel.updateMany({ where: { tenantId: ctx.workspaceId, isDefault: true }, data: { isDefault: false } });
      await db.funnel.update({
        where: { id: funnel.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.is_default ? { isDefault: true } : {}),
          ...(input.entry_stage_id ? { entryStageId: input.entry_stage_id } : {}),
          ...(input.create_from_inbound !== undefined ? { createFromInbound: input.create_from_inbound } : {}),
          ...(input.auto_apply_threshold !== undefined ? { autoApplyThreshold: input.auto_apply_threshold } : {}),
          ...(input.stuck_touches !== undefined ? { stuckTouches: input.stuck_touches } : {}),
          ...(input.stuck_days !== undefined ? { stuckDays: input.stuck_days } : {}),
          ...(input.duplicate_policy ? { duplicatePolicy: input.duplicate_policy } : {}),
          ...(input.handoff_rules ? { handoffRulesJson: json(input.handoff_rules) } : {}),
        },
      });
      await this.audit(db, ctx, 'funnel.updated', funnel.id, { changed: Object.keys(input) });
    });
    return this.get(ctx, id);
  }

  /** A funnel is archived, never deleted: its history and reports stay readable. */
  async archive(ctx: WorkspaceContext, id: string): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    await withWorkspace(ctx, async (db) => {
      const funnel = await this.load(db, ctx, id);
      if (funnel.status === 'archived') return;
      if (funnel.isDefault) throw new AppError('CONFLICT', 'This is the default funnel. Make another funnel the default first.');
      const live = await db.lead.count({ where: { funnelId: funnel.id, ...LIVE_LEAD } });
      if (live > 0) throw new AppError('FUNNEL_HAS_LEADS', `This funnel still has ${live} open ${live === 1 ? 'lead' : 'leads'}. Move or close them first.`);
      await db.funnel.update({ where: { id: funnel.id }, data: { status: 'archived' } });
      await this.audit(db, ctx, 'funnel.archived', funnel.id, {});
    });
    return this.get(ctx, id);
  }

  async addStage(ctx: WorkspaceContext, id: string, body: unknown): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const { after_stage_id: afterId, ...input } = createStageRequest.parse(body ?? {});
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    await withWorkspace(ctx, async (db) => {
      const funnel = await this.loadActive(db, ctx, id);
      const live = funnel.stages;
      const open = live.filter((s) => s.type === 'open');
      const after = afterId ? open.find((s) => s.id === afterId) : open.at(-1);
      if (afterId && !after) throw new AppError('VALIDATION_FAILED', 'A stage is added after one of this funnel’s open stages.', [{ field: 'after_stage_id', message: 'Choose an open stage of this funnel.' }]);

      // Deleted stages keep their key too, so history never points at a reused one.
      const taken = new Set((await db.stage.findMany({ where: { funnelId: funnel.id }, select: { key: true } })).map((s) => s.key));
      const key = stageKeyFor(input.name, taken);
      const at = after ? live.findIndex((s) => s.id === after.id) + 1 : 0;
      const shapes = live.map(stageShape);
      shapes.splice(at, 0, { key, type: 'open', ...input });
      assertValidShape(shapes);
      const before = limited(funnel);
      assertWithinPlan(limits, before, { ...before, stages: shapes });
      if (input.call_behaviour === 'handoff') await this.assertHandoffTarget(db, ctx, funnel.id, input.handoff_funnel_id ?? null);

      const created = await db.stage.create({ data: { tenantId: ctx.workspaceId, funnelId: funnel.id, key, type: 'open', position: live.length + 1, ...stageData(input) } });
      const order = live.map((s) => s.id);
      order.splice(at, 0, created.id);
      await this.renumber(db, funnel.id, order);
      await this.bumpPlaybook(db, funnel.id);
      await this.audit(db, ctx, 'funnel.stage_added', funnel.id, { stage_id: created.id, key });
    });
    return this.get(ctx, id);
  }

  /** C6 "Preview agent playbook": written from the stages as they are now, nothing stored. */
  async playbook(ctx: WorkspaceContext, id: string): Promise<FunnelPlaybookResponse> {
    await this.assertEnabled(ctx);
    const funnel = await withWorkspace(ctx, (db) => this.load(db, ctx, id));
    return { funnel_id: funnel.id, playbook_version: funnel.playbookVersion, text: stagePlaybook(funnel.name, funnel.stages.map(stageShape)) };
  }

  async updateStage(ctx: WorkspaceContext, id: string, stageId: string, body: unknown): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const { type: newType, ...input } = updateStageRequest.parse(body ?? {});
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    await withWorkspace(ctx, async (db) => {
      let funnel = await this.loadActive(db, ctx, id);
      if (!funnel.stages.some((s) => s.id === stageId)) throw AppError.notFound('Stage');
      if (newType && funnel.stages.find((s) => s.id === stageId)!.type !== newType) {
        await this.swapTerminal(db, ctx, funnel, stageId, newType);
        funnel = await this.loadActive(db, ctx, id);
        if (Object.keys(input).length === 0) return;
      }
      const row = funnel.stages.find((s) => s.id === stageId)!;
      const { key, type, ...current } = stageShape(row);
      const next = { ...current, ...input };
      const shapes = funnel.stages.map((s) => (s.id === row.id ? { key, type, ...next } : stageShape(s)));
      assertValidShape(shapes);
      const before = limited(funnel);
      assertWithinPlan(limits, before, { ...before, stages: shapes });
      // Asked only of a request that touches the hand-off: a stage saved before targets existed stays editable.
      if (next.call_behaviour === 'handoff' && ('call_behaviour' in input || 'handoff_funnel_id' in input)) {
        if (type !== 'open') throw new AppError('VALIDATION_FAILED', 'Only a stage before Won and Lost hands its leads off.', [{ field: 'call_behaviour', message: 'Won and Lost hand off through the funnel’s hand-off rules.' }]);
        await this.assertHandoffTarget(db, ctx, funnel.id, next.handoff_funnel_id ?? null);
      }
      await db.stage.update({ where: { id: row.id }, data: stageData(next) });
      if (PLAYBOOK_FIELDS.some((f) => f in input)) await this.bumpPlaybook(db, funnel.id);
      await this.audit(db, ctx, 'funnel.stage_updated', funnel.id, { stage_id: row.id, changed: Object.keys(input) });
    });
    return this.get(ctx, id);
  }

  /**
   * C6 "set type (one won, one lost)", read with CRM §5.1's "exactly one": an open stage takes
   * over as the Won or Lost stage, and the stage that was becomes an open one in its place.
   *
   * Only while neither stage has ever held a lead. A lead that was won would otherwise sit in
   * an open stage, and one that only passed the other would read as having reached Won; no
   * lead is moved and no history rewritten to make a swap fit (ADR 0053 §14).
   */
  private async swapTerminal(db: Db, ctx: WorkspaceContext, funnel: FunnelRow, stageId: string, type: 'won' | 'lost'): Promise<void> {
    const chosen = funnel.stages.find((s) => s.id === stageId)!;
    if (chosen.type !== 'open') throw new AppError('CONFLICT', 'A funnel has one Won and one Lost stage. Pick one of its other stages.');
    const old = funnel.stages.find((s) => s.type === type)!;
    const ids = [old.id, chosen.id];
    const used =
      (await db.lead.count({ where: { stageId: { in: ids } } })) +
      (await db.stageHistory.count({ where: { OR: [{ toStageId: { in: ids } }, { fromStageId: { in: ids } }] } }));
    if (used > 0) throw new AppError('STAGE_HAS_HISTORY', 'This stage has lead history and cannot be changed. You can rename it instead.');

    // The old stage takes the chosen one's place among the open stages; the chosen one goes last with the other terminal.
    const shapes = funnel.stages.map((s) => (s.id === chosen.id ? { ...stageShape(old), type: 'open' as const } : s.id === old.id ? { ...stageShape(chosen), type } : stageShape(s)));
    const problems = funnelProblems(shapes);
    if (problems.some((p) => p.kind === 'goal_missing' || p.kind === 'exit_criterion_missing')) {
      throw new AppError('VALIDATION_FAILED', `"${old.name}" would become an ordinary stage. Give it a goal and an exit criterion first.`, [{ field: 'type', message: 'The current stage of this type needs a goal and an exit criterion before it can become an ordinary stage.' }]);
    }
    assertValidShape(shapes);

    // In this order: the partial unique indexes allow one Won and one Lost stage at any moment.
    await db.stage.update({ where: { id: old.id }, data: { type: 'open' } });
    await db.stage.update({ where: { id: chosen.id }, data: { type } });
    await this.renumber(db, funnel.id, funnel.stages.map((s) => (s.id === chosen.id ? old.id : s.id === old.id ? chosen.id : s.id)));

    const rules = parsed(z.array(funnelHandoffRule), funnel.handoffRulesJson, []).map((r) => (r.from_stage_id === old.id ? { ...r, from_stage_id: chosen.id } : r));
    const entryStageId = funnel.entryStageId === chosen.id ? old.id : funnel.entryStageId;
    await db.funnel.update({ where: { id: funnel.id }, data: { handoffRulesJson: json(rules), entryStageId } });
    await db.leadList.updateMany({ where: { funnelId: funnel.id, entryStageId: chosen.id }, data: { entryStageId: null } });
    await this.bumpPlaybook(db, funnel.id);
    await this.audit(db, ctx, 'funnel.stage_type_changed', funnel.id, { stage_id: chosen.id, type, was_stage_id: old.id });
  }

  /**
   * Soft delete: `stage_history` references a stage for ever. Won and Lost are never deleted.
   * With `move_to`, the stage's open and parked leads go to that open stage first, each with
   * its own history row, in the same transaction (C6 "move leads to…").
   */
  async deleteStage(ctx: WorkspaceContext, id: string, stageId: string, query: unknown = {}): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const { move_to: moveTo } = deleteStageQuery.parse(query ?? {});
    let moved: string[] = [];
    await withWorkspace(ctx, async (db) => {
      const funnel = await this.loadActive(db, ctx, id);
      const row = funnel.stages.find((s) => s.id === stageId);
      if (!row) throw AppError.notFound('Stage');
      if (row.type !== 'open') throw new AppError('CONFLICT', 'A funnel keeps its Won and Lost stages. Rename them instead.');
      const target = moveTo ? funnel.stages.find((s) => s.id === moveTo) : undefined;
      if (moveTo && (!target || target.id === row.id || target.type !== 'open')) {
        throw new AppError('VALIDATION_FAILED', 'Leads can be moved to another open stage of this funnel.', [{ field: 'move_to', message: 'Choose another open stage of this funnel.' }]);
      }
      const rest = funnel.stages.filter((s) => s.id !== row.id);
      assertValidShape(rest.map(stageShape));
      const held = await db.lead.findMany({ where: { stageId: row.id, ...LIVE_LEAD }, select: { id: true } });
      if (held.length > 0 && !target) {
        throw new AppError('STAGE_HAS_LEADS', `This stage still holds ${held.length} ${held.length === 1 ? 'lead' : 'leads'}. Move them to another stage first.`);
      }
      if (held.length > STAGE_MOVE_MAX) {
        throw new AppError('STAGE_HAS_LEADS', `This stage holds ${held.length.toLocaleString('en-US')} leads, more than can be moved in one step. Move some of them from the Leads list first, then delete the stage.`);
      }
      if (held.length > 0 && target) {
        await this.moveHeld(db, ctx, funnel.id, row, target, held.map((l) => l.id));
        moved = held.map((l) => l.id);
      }

      await db.stage.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
      if (funnel.entryStageId === row.id) await db.funnel.update({ where: { id: funnel.id }, data: { entryStageId: rest.find((s) => s.type === 'open')!.id } });
      await db.leadList.updateMany({ where: { funnelId: funnel.id, entryStageId: row.id }, data: { entryStageId: null } });
      await this.renumber(db, funnel.id, rest.map((s) => s.id));
      await this.bumpPlaybook(db, funnel.id);
      await this.audit(db, ctx, 'funnel.stage_deleted', funnel.id, { stage_id: row.id, key: row.key, ...(held.length > 0 && target ? { moved_leads: held.length, moved_to_stage_id: target.id } : {}) });
    }, { timeout: STAGE_MOVE_TIMEOUT_MS });
    for (const leadId of moved) void this.events.publish(ctx.workspaceId, `lead:${leadId}`, 'stage_changed', { lead_id: leadId });
    return this.get(ctx, id);
  }

  /**
   * The leads of a stage that is going away, moved between two open stages: status and
   * `manual_hold` stay as they were (nobody decided anything about the lead), the stage's own
   * counters and the stuck flag start again, as on any move.
   */
  private async moveHeld(db: Db, ctx: WorkspaceContext, funnelId: string, from: StageRow, to: StageRow, leadIds: string[]): Promise<void> {
    const reason = `The stage "${from.name}" was removed.`;
    const enteredStageAt = new Date();
    for (let start = 0; start < leadIds.length; start += STAGE_MOVE_CHUNK) {
      const chunk = leadIds.slice(start, start + STAGE_MOVE_CHUNK);
      await db.lead.updateMany({
        where: { id: { in: chunk } },
        data: { stageId: to.id, enteredStageAt, touchesInStage: 0, stuck: false, stuckSince: null, stuckBlocker: null, stuckActionTaken: null },
      });
      await db.stageHistory.createMany({
        data: chunk.map((leadId) => ({ tenantId: ctx.workspaceId, leadId, funnelId, fromStageId: from.id, toStageId: to.id, decision: 'manual' as const, reason, actorType: 'user', actorUserId: ctx.userId })),
      });
      await db.leadActivity.createMany({
        data: chunk.map((leadId) => ({
          tenantId: ctx.workspaceId,
          leadId,
          type: 'stage',
          payloadJson: json({ decision: 'manual', from_stage_id: from.id, to_stage_id: to.id, backward: to.position < from.position, reason, via: 'stage_deleted' }),
          actorType: 'user',
          actorUserId: ctx.userId,
        })),
      });
    }
  }

  async reorderStages(ctx: WorkspaceContext, id: string, body: unknown): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const { stage_ids: ids } = reorderStagesRequest.parse(body ?? {});
    await withWorkspace(ctx, async (db) => {
      const funnel = await this.loadActive(db, ctx, id);
      const open = funnel.stages.filter((s) => s.type === 'open');
      const same = ids.length === open.length && new Set(ids).size === ids.length && open.every((s) => ids.includes(s.id));
      if (!same) throw new AppError('VALIDATION_FAILED', 'Send every open stage of this funnel once, in its new order.', [{ field: 'stage_ids', message: 'The list must hold each open stage exactly once.' }]);
      const terminal = funnel.stages.filter((s) => s.type !== 'open').map((s) => s.id);
      await this.renumber(db, funnel.id, [...ids, ...terminal]);
      await this.bumpPlaybook(db, funnel.id);
      await this.audit(db, ctx, 'funnel.stages_reordered', funnel.id, { stage_ids: ids });
    });
    return this.get(ctx, id);
  }

  /**
   * A workspace's first funnel, made from the default template the first time funnels are
   * read. Two first reads race on `funnels_one_default_idx`; the loser finds the winner's.
   */
  async ensureDefault(ctx: WorkspaceContext): Promise<void> {
    const existing = await withWorkspace(ctx, (db) => db.funnel.count({ where: { tenantId: ctx.workspaceId } }));
    if (existing > 0) return;
    try {
      await withWorkspace(ctx, async (db) => {
        // Counted again under the lock a funnel create takes: two first reads at once (two tabs)
        // otherwise both saw none, and the second made a non-default funnel.
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'funnels:' + ctx.workspaceId}))`;
        if ((await db.funnel.count({ where: { tenantId: ctx.workspaceId } })) > 0) return;
        await this.createFromTemplate(db, ctx, DEFAULT_FUNNEL_TEMPLATE, {});
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }

  /**
   * `limits` is left out for the workspace's first funnel, which is never refused. A template's
   * own time rules and hand-offs are stored whatever the plan: the plan decides whether they
   * run, when they are due (ADR 0053 §11), so only its size is checked here.
   */
  private async createFromTemplate(db: Db, ctx: WorkspaceContext, templateId: string, opts: { name?: string; industry?: string }, limits?: LeadLimits): Promise<string> {
    const row = await db.funnelTemplate.findFirst({ where: { id: templateId, active: true } });
    const template = row ? templateFromRow(row) : null;
    if (!template) throw AppError.notFound('Funnel template');
    assertValidShape(template.stages);
    if (limits) assertWithinPlan({ ...limits, time_rules: true, handoff_rules: true }, { stages: [], handoff_rules: [] }, { stages: template.stages, handoff_rules: [] });

    const hasDefault = (await db.funnel.count({ where: { tenantId: ctx.workspaceId, isDefault: true, status: 'active' } })) > 0;
    const funnel = await db.funnel.create({
      data: {
        tenantId: ctx.workspaceId,
        name: opts.name ?? template.name,
        description: template.description || null,
        templateId: template.id,
        templateVersion: template.version,
        industry: opts.industry ?? null,
        funnelType: template.funnel_type,
        isDefault: !hasDefault,
        // Inbound callers with no lead land in the default funnel (ADR 0053 §5 #9).
        createFromInbound: !hasDefault,
        stuckTouches: template.default_rules.stuck_touches,
        stuckDays: template.default_rules.stuck_days,
        createdBy: ctx.userId,
      },
    });
    const ids: string[] = [];
    for (const [index, { key, type, ...stage }] of template.stages.entries()) {
      const created = await db.stage.create({ data: { tenantId: ctx.workspaceId, funnelId: funnel.id, key, type, position: index + 1, ...stageData(stage) } });
      ids.push(created.id);
    }
    await db.funnel.update({ where: { id: funnel.id }, data: { entryStageId: ids[template.stages.findIndex((s) => s.type === 'open')]! } });
    await this.audit(db, ctx, 'funnel.created', funnel.id, { template_id: template.id, template_version: template.version, is_default: !hasDefault });
    return funnel.id;
  }

  /** A stage that hands off names another active funnel of the workspace (CRM §5.4 "hand off to funnel X"). */
  private async assertHandoffTarget(db: Db, ctx: WorkspaceContext, funnelId: string, targetId: string | null): Promise<void> {
    const refuse = (message: string): never => {
      throw new AppError('VALIDATION_FAILED', message, [{ field: 'handoff_funnel_id', message }]);
    };
    if (!targetId) refuse('Choose the funnel this stage hands its leads to.');
    if (targetId === funnelId) refuse('A hand-off goes to another funnel.');
    const target = await db.funnel.findFirst({ where: { id: targetId!, tenantId: ctx.workspaceId, status: 'active' }, select: { id: true } });
    if (!target) refuse('The funnel to hand off to was not found.');
  }

  /** A hand-off starts at this funnel's Won or Lost stage and ends in another active funnel of the workspace. */
  private async assertHandoffRules(db: Db, ctx: WorkspaceContext, funnel: FunnelRow, rules: Array<z.infer<typeof funnelHandoffRule>>): Promise<void> {
    const refuse = (index: number, message: string): never => {
      throw new AppError('VALIDATION_FAILED', message, [{ field: `handoff_rules.${index}`, message }]);
    };
    for (const [index, rule] of rules.entries()) {
      if (!funnel.stages.some((s) => s.id === rule.from_stage_id && s.type !== 'open')) refuse(index, 'A hand-off starts at this funnel’s Won or Lost stage.');
      if (rule.to_funnel_id === funnel.id) refuse(index, 'A hand-off goes to another funnel.');
      const target = await db.funnel.findFirst({ where: { id: rule.to_funnel_id, tenantId: ctx.workspaceId, status: 'active' }, include: { stages: { where: { deletedAt: null } } } });
      if (!target) refuse(index, 'The funnel to hand off to was not found.');
      if (rule.to_stage_id && !target!.stages.some((s) => s.id === rule.to_stage_id && s.type === 'open')) refuse(index, 'Leads enter the other funnel at one of its open stages.');
    }
  }

  private async load(db: Db, ctx: WorkspaceContext, id: string): Promise<FunnelRow> {
    if (!uuid.safeParse(id).success) throw AppError.notFound('Funnel');
    const row = await db.funnel.findFirst({ where: { id, tenantId: ctx.workspaceId }, include: { stages: true } });
    if (!row) throw AppError.notFound('Funnel');
    return { ...row, stages: row.stages.filter((s) => s.deletedAt === null).sort((a, b) => a.position - b.position) };
  }

  private async loadActive(db: Db, ctx: WorkspaceContext, id: string): Promise<FunnelRow> {
    const funnel = await this.load(db, ctx, id);
    if (funnel.status !== 'active') throw new AppError('CONFLICT', 'This funnel is archived and can no longer be changed.');
    return funnel;
  }

  /** Live stages take 1..n in the order given; deleted ones follow, so no two rows share a position. */
  private async renumber(db: Db, funnelId: string, liveOrder: string[]): Promise<void> {
    const deleted = await db.stage.findMany({ where: { funnelId, deletedAt: { not: null } }, orderBy: { position: 'asc' }, select: { id: true } });
    const order = [...liveOrder, ...deleted.map((s) => s.id).filter((id) => !liveOrder.includes(id))];
    for (const [index, id] of order.entries()) await db.stage.updateMany({ where: { id, funnelId, position: { not: index + 1 } }, data: { position: index + 1 } });
  }

  private async bumpPlaybook(db: Db, funnelId: string): Promise<void> {
    await db.funnel.update({ where: { id: funnelId }, data: { playbookVersion: { increment: 1 } } });
  }

  private async leadCounts(db: Db, workspaceId: string, funnelIds: string[]): Promise<Map<string, number>> {
    const groups = await db.lead.groupBy({ by: ['stageId'], where: { tenantId: workspaceId, funnelId: { in: funnelIds }, ...LIVE_LEAD }, _count: { _all: true } });
    return new Map(groups.map((g) => [g.stageId, g._count._all]));
  }

  private async facts(db: Db, workspaceId: string, rows: FunnelRow[], now = new Date()): Promise<FunnelFacts> {
    // Only the funnels asked about: a single funnel is re-read after every stage write.
    const funnelIds = rows.map((r) => r.id);
    if (funnelIds.length === 0) return { stageLeads: new Map(), lists: new Map(), agents: new Map(), conversion: new Map() };
    const stageLeads = await this.leadCounts(db, workspaceId, funnelIds);
    const lists = await this.listCounts(db, workspaceId, funnelIds);
    const agents = await this.funnelAgents(db, workspaceId, rows.map((r) => r.agentId).filter((id): id is string => id !== null));
    const conversion = await this.conversions(db, workspaceId, funnelIds, now);
    return { stageLeads, lists, agents, conversion };
  }

  private async listCounts(db: Db, workspaceId: string, funnelIds: string[]): Promise<Map<string, number>> {
    const groups = await db.leadList.groupBy({ by: ['funnelId'], where: { tenantId: workspaceId, funnelId: { in: funnelIds }, status: { not: 'archived' } }, _count: { _all: true } });
    return new Map(groups.map((g) => [g.funnelId, g._count._all]));
  }

  /**
   * Read through `funnels.agent_id`. CRM §12 also names `agents.funnel_id` and does not say
   * which of the two decides; nothing writes either yet (ADR 0053 §14).
   */
  private async funnelAgents(db: Db, workspaceId: string, ids: string[]): Promise<Map<string, FunnelAgent>> {
    if (ids.length === 0) return new Map();
    const agents = await db.agent.findMany({ where: { id: { in: ids }, tenantId: workspaceId, deletedAt: null }, select: { id: true, name: true, publishedVersion: true } });
    const versions = await db.agentVersion.findMany({
      where: { agentId: { in: agents.map((a) => a.id) } },
      select: { agentId: true, versionNo: true, playbookVersion: true },
      orderBy: { versionNo: 'desc' },
    });
    return new Map(
      agents.map((agent) => {
        const own = versions.filter((v) => v.agentId === agent.id);
        const shown = (agent.publishedVersion === null ? undefined : own.find((v) => v.versionNo === agent.publishedVersion)) ?? own[0];
        const published = shown !== undefined && shown.versionNo === agent.publishedVersion;
        return [agent.id, { id: agent.id, name: agent.name, version_no: shown?.versionNo ?? null, published, playbook_version: shown?.playbookVersion ?? null }];
      }),
    );
  }

  /**
   * CRM §5.9 funnel conversion over the leads that entered in the last 30 days. "Reached
   * Won" is the history's word, not the lead's status now: a deal reopened later was still won.
   */
  private async conversions(db: Db, workspaceId: string, funnelIds: string[], now: Date): Promise<Map<string, FunnelConversion>> {
    const since = new Date(now.getTime() - FUNNEL_CONVERSION_DAYS * 86_400_000);
    const rows = await db.$queryRaw<Array<{ funnel_id: string; entered: bigint; won: bigint }>>`
      SELECT l.funnel_id,
             count(*) AS entered,
             count(*) FILTER (
               WHERE l.status = 'won' OR EXISTS (
                 SELECT 1 FROM stage_history h JOIN stages s ON s.id = h.to_stage_id
                 WHERE h.lead_id = l.id AND s.type = 'won'
               )
             ) AS won
      FROM leads l
      WHERE l.tenant_id = ${workspaceId}::uuid AND l.funnel_id = ANY(${funnelIds}::uuid[]) AND l.deleted_at IS NULL AND l.created_at >= ${since}
      GROUP BY l.funnel_id`;
    const found = new Map<string, FunnelConversion>();
    for (const row of rows) {
      const conversion = conversionOf(Number(row.entered), Number(row.won));
      if (conversion) found.set(row.funnel_id, conversion);
    }
    return found;
  }

  private toResponse(row: FunnelRow, facts: FunnelFacts): FunnelResponse {
    const stages: StageResponse[] = row.stages
      .filter((s) => s.deletedAt === null)
      .sort((a, b) => a.position - b.position)
      .map((s) => ({ id: s.id, position: s.position, ...stageShape(s), lead_count: facts.stageLeads.get(s.id) ?? 0 }));
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      template_id: row.templateId,
      industry: row.industry,
      funnel_type: parsed(funnelType, row.funnelType, 'inbound'),
      is_default: row.isDefault,
      status: row.status,
      entry_stage_id: row.entryStageId,
      create_from_inbound: row.createFromInbound,
      auto_apply_threshold: row.autoApplyThreshold.toNumber(),
      stuck_touches: row.stuckTouches,
      stuck_days: row.stuckDays,
      handoff_rules: parsed(z.array(funnelHandoffRule), row.handoffRulesJson, []),
      duplicate_policy: parsed(duplicatePolicy, row.duplicatePolicy, 'skip'),
      agent_id: row.agentId,
      playbook_version: row.playbookVersion,
      list_count: facts.lists.get(row.id) ?? 0,
      agent: (row.agentId && facts.agents.get(row.agentId)) || null,
      conversion: facts.conversion.get(row.id) ?? null,
      stages,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
  }

  private async audit(db: Db, ctx: WorkspaceContext, action: string, funnelId: string, meta: Record<string, unknown>): Promise<void> {
    await db.auditLog.create({
      data: { tenantId: ctx.workspaceId, actorUserId: ctx.userId, action, targetType: 'funnel', targetId: funnelId, ip: ctx.ip ?? null, metaJson: json({ ...meta, request_id: ctx.requestId ?? null }) },
    });
  }
}

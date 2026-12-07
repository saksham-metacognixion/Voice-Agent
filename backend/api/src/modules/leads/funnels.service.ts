import { Injectable } from '@nestjs/common';
import { Prisma, isUniqueViolation, withWorkspace } from '@portal/db';
import {
  type FieldError,
  type FunnelProblem,
  type FunnelResponse,
  type FunnelTemplate,
  type FunnelTemplatesResponse,
  type FunnelsResponse,
  type StageResponse,
  type TemplateStage,
  cadence,
  captureField,
  createFunnelRequest,
  createStageRequest,
  duplicatePolicy,
  funnelHandoffRule,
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

type Db = Prisma.TransactionClient;
type StageRow = Prisma.StageGetPayload<object>;
type FunnelRow = Prisma.FunnelGetPayload<{ include: { stages: true } }>;

/** The template a workspace's first funnel is made from (CRM §5.1). */
export const DEFAULT_FUNNEL_TEMPLATE = 'inbound_lead';

/** Open and parked leads hold a stage and a funnel; won, lost and deleted ones do not. */
const LIVE_LEAD = { status: { in: ['open', 'unreachable', 'bad_number'] as Array<'open' | 'unreachable' | 'bad_number'> }, deletedAt: null };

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
  constructor(private readonly config: PlatformConfigService) {}

  private async assertEnabled(ctx: WorkspaceContext): Promise<void> {
    const flags = await this.config.flagsFor(ctx.workspaceId);
    if (flags.flags.leads !== true) throw new AppError('LEADS_DISABLED', 'Leads is not available for this workspace yet.');
  }

  async templates(ctx: WorkspaceContext): Promise<FunnelTemplatesResponse> {
    await this.assertEnabled(ctx);
    const rows = await withWorkspace(ctx, (db) => db.funnelTemplate.findMany({ where: { active: true }, orderBy: { createdAt: 'asc' } }));
    return { templates: rows.map(templateFromRow).filter((t): t is FunnelTemplate => t !== null) };
  }

  async list(ctx: WorkspaceContext): Promise<FunnelsResponse> {
    await this.assertEnabled(ctx);
    await this.ensureDefault(ctx);
    return withWorkspace(ctx, async (db) => {
      const rows = await db.funnel.findMany({ where: { tenantId: ctx.workspaceId }, include: { stages: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
      const counts = await this.leadCounts(db, ctx.workspaceId);
      return { funnels: rows.map((row) => this.toResponse(row, counts)) };
    });
  }

  async get(ctx: WorkspaceContext, id: string): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    return withWorkspace(ctx, async (db) => this.toResponse(await this.load(db, ctx, id), await this.leadCounts(db, ctx.workspaceId)));
  }

  async create(ctx: WorkspaceContext, body: unknown): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const input = createFunnelRequest.parse(body ?? {});
    const id = await withWorkspace(ctx, (db) => this.createFromTemplate(db, ctx, input.template_id, { name: input.name, industry: input.industry }));
    return this.get(ctx, id);
  }

  async update(ctx: WorkspaceContext, id: string, body: unknown): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const input = updateFunnelRequest.parse(body ?? {});
    await withWorkspace(ctx, async (db) => {
      const funnel = await this.loadActive(db, ctx, id);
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

      const created = await db.stage.create({ data: { tenantId: ctx.workspaceId, funnelId: funnel.id, key, type: 'open', position: live.length + 1, ...stageData(input) } });
      const order = live.map((s) => s.id);
      order.splice(at, 0, created.id);
      await this.renumber(db, funnel.id, order);
      await this.bumpPlaybook(db, funnel.id);
      await this.audit(db, ctx, 'funnel.stage_added', funnel.id, { stage_id: created.id, key });
    });
    return this.get(ctx, id);
  }

  async updateStage(ctx: WorkspaceContext, id: string, stageId: string, body: unknown): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    const input = updateStageRequest.parse(body ?? {});
    await withWorkspace(ctx, async (db) => {
      const funnel = await this.loadActive(db, ctx, id);
      const row = funnel.stages.find((s) => s.id === stageId);
      if (!row) throw AppError.notFound('Stage');
      const { key, type, ...current } = stageShape(row);
      const next = { ...current, ...input };
      assertValidShape(funnel.stages.map((s) => (s.id === row.id ? { key, type, ...next } : stageShape(s))));
      await db.stage.update({ where: { id: row.id }, data: stageData(next) });
      if (PLAYBOOK_FIELDS.some((f) => f in input)) await this.bumpPlaybook(db, funnel.id);
      await this.audit(db, ctx, 'funnel.stage_updated', funnel.id, { stage_id: row.id, changed: Object.keys(input) });
    });
    return this.get(ctx, id);
  }

  /** Soft delete: `stage_history` references a stage for ever. Won and Lost are never deleted. */
  async deleteStage(ctx: WorkspaceContext, id: string, stageId: string): Promise<FunnelResponse> {
    await this.assertEnabled(ctx);
    await withWorkspace(ctx, async (db) => {
      const funnel = await this.loadActive(db, ctx, id);
      const row = funnel.stages.find((s) => s.id === stageId);
      if (!row) throw AppError.notFound('Stage');
      if (row.type !== 'open') throw new AppError('CONFLICT', 'A funnel keeps its Won and Lost stages. Rename them instead.');
      const live = await db.lead.count({ where: { stageId: row.id, ...LIVE_LEAD } });
      if (live > 0) throw new AppError('STAGE_HAS_LEADS', `This stage still holds ${live} ${live === 1 ? 'lead' : 'leads'}. Move them to another stage first.`);
      const rest = funnel.stages.filter((s) => s.id !== row.id);
      assertValidShape(rest.map(stageShape));

      await db.stage.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
      if (funnel.entryStageId === row.id) await db.funnel.update({ where: { id: funnel.id }, data: { entryStageId: rest.find((s) => s.type === 'open')!.id } });
      await db.leadList.updateMany({ where: { funnelId: funnel.id, entryStageId: row.id }, data: { entryStageId: null } });
      await this.renumber(db, funnel.id, rest.map((s) => s.id));
      await this.bumpPlaybook(db, funnel.id);
      await this.audit(db, ctx, 'funnel.stage_deleted', funnel.id, { stage_id: row.id, key: row.key });
    });
    return this.get(ctx, id);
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
      await withWorkspace(ctx, (db) => this.createFromTemplate(db, ctx, DEFAULT_FUNNEL_TEMPLATE, {}));
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }

  private async createFromTemplate(db: Db, ctx: WorkspaceContext, templateId: string, opts: { name?: string; industry?: string }): Promise<string> {
    const row = await db.funnelTemplate.findFirst({ where: { id: templateId, active: true } });
    const template = row ? templateFromRow(row) : null;
    if (!template) throw AppError.notFound('Funnel template');
    assertValidShape(template.stages);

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

  private async leadCounts(db: Db, workspaceId: string): Promise<Map<string, number>> {
    const groups = await db.lead.groupBy({ by: ['stageId'], where: { tenantId: workspaceId, ...LIVE_LEAD }, _count: { _all: true } });
    return new Map(groups.map((g) => [g.stageId, g._count._all]));
  }

  private toResponse(row: FunnelRow, counts: Map<string, number>): FunnelResponse {
    const stages: StageResponse[] = row.stages
      .filter((s) => s.deletedAt === null)
      .sort((a, b) => a.position - b.position)
      .map((s) => ({ id: s.id, position: s.position, ...stageShape(s), lead_count: counts.get(s.id) ?? 0 }));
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

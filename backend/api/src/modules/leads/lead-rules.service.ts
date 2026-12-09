import { Injectable, Logger } from '@nestjs/common';
import { Prisma, adminDb, isUniqueViolation } from '@portal/db';
import { type FunnelHandoffRule, type LeadLimits, type TimeRule, dueHandoffRule, funnelHandoffRule, ruleTaskTitle, stuckPlaybook, timeRule, timeRuleDue } from '@portal/schemas';
import { z } from 'zod';
import { PlatformConfigService } from '../config';
import { EventsService } from '../events';
import { STORED_LEAD } from './funnels.service';
import { createHandedOffLead } from './lead-handoff';
import { LIVE_STATUSES } from './lead-view';

/** Leads read per round trip. */
const BATCH = 500;

export interface TimeRulesTick {
  workspaces: number;
  /** Workspaces holding a time rule their plan does not run. */
  not_in_plan: number;
  examined: number;
  tasks: number;
  moved: number;
}

export interface HandoffsTick {
  workspaces: number;
  /** Workspaces holding a hand-off their plan does not run. */
  not_in_plan: number;
  examined: number;
  handed_off: number;
  /** Due hand-offs that made no lead, by why. */
  refused: Partial<Record<HandoffRefusal, number>>;
}

/** Why a due hand-off made no lead. None of these is an error: the lead is looked at again tomorrow. */
export type HandoffRefusal = 'already' | 'changed' | 'target_gone' | 'dnc' | 'lead_exists' | 'no_room';

type RuleStage = Prisma.StageGetPayload<{ include: { funnel: { select: { stages: { select: { id: true; key: true; type: true } } } } } }>;
type RuleLead = Prisma.LeadGetPayload<{ include: { contact: { select: { firstName: true; lastName: true; company: true } } } }>;
type ClosedLead = Prisma.LeadGetPayload<{ include: { contact: { select: { phoneE164: true } } } }>;
type Tx = Prisma.TransactionClient;

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

function fieldsOf(value: unknown): Record<string, { value?: unknown }> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, { value?: unknown }>) : {};
}

function leadName(lead: RuleLead): string {
  const person = [lead.contact.firstName, lead.contact.lastName].filter(Boolean).join(' ');
  return person || lead.contact.company || 'this lead';
}

const taskKey = (leadId: string, stageId: string, due: number) => `time_rule:${leadId}:${stageId}:${new Date(due).toISOString()}`;

/** Kept on the history row, and what a second run looks for: a rule moves a lead once per date. */
const moveReason = (rule: TimeRule, due: number) => `Time rule: ${rule.after_hours} h after ${rule.field} (${new Date(due).toISOString()})`;

/**
 * CRM §14.5 `time-rules` (hourly) and `handoffs` (daily), ADR 0053 §15. Both cross
 * workspaces, so they run on `adminDb`, and both ask the workspace's plan as they run
 * (ADR 0053 §11): a rule stored on a plan that no longer runs it stays stored and does nothing.
 */
@Injectable()
export class LeadRulesService {
  private readonly log = new Logger(LeadRulesService.name);

  constructor(
    private readonly config: PlatformConfigService,
    private readonly events: EventsService,
  ) {}

  // ------------------------------------------------------------------ time rules

  async runTimeRules(now = new Date()): Promise<TimeRulesTick> {
    const tick: TimeRulesTick = { workspaces: 0, not_in_plan: 0, examined: 0, tasks: 0, moved: 0 };
    const stages: RuleStage[] = await adminDb.stage.findMany({
      where: { type: 'open', deletedAt: null, timeRuleJson: { not: Prisma.AnyNull }, funnel: { status: 'active' } },
      include: { funnel: { select: { stages: { where: { deletedAt: null }, select: { id: true, key: true, type: true } } } } },
    });
    const byTenant = new Map<string, RuleStage[]>();
    for (const stage of stages) byTenant.set(stage.tenantId, [...(byTenant.get(stage.tenantId) ?? []), stage]);

    for (const [tenantId, own] of byTenant) {
      // One workspace that cannot be read must not cost the others their tick.
      try {
        const limits = await this.limitsIfOn(tenantId);
        if (!limits) continue;
        if (!limits.time_rules) {
          tick.not_in_plan += 1;
          continue;
        }
        const tenant = await adminDb.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
        if (!tenant) continue;
        tick.workspaces += 1;
        for (const stage of own) await this.runStageRule(stage, tenant.timezone, now, tick);
      } catch (error) {
        this.log.error(`time-rules: workspace ${tenantId} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return tick;
  }

  private async runStageRule(stage: RuleStage, timeZone: string, now: Date, tick: TimeRulesTick): Promise<void> {
    const parsed = timeRule.safeParse(stage.timeRuleJson);
    if (!parsed.success) return;
    const rule = parsed.data;
    // A clock moves a lead between open stages only: Won and Lost are a person's decision (CRM §5.5).
    const target = rule.action === 'move' ? stage.funnel.stages.find((s) => s.key === rule.to_stage_key && s.type === 'open' && s.id !== stage.id) : undefined;
    if (rule.action === 'move' && !target) return;

    let after: string | undefined;
    for (;;) {
      const batch: RuleLead[] = await adminDb.lead.findMany({
        where: { tenantId: stage.tenantId, stageId: stage.id, status: 'open', deletedAt: null, ...(after ? { id: { gt: after } } : {}) },
        include: { contact: { select: { firstName: true, lastName: true, company: true } } },
        orderBy: { id: 'asc' },
        take: BATCH,
      });
      tick.examined += batch.length;
      const due = batch.flatMap((lead) => {
        const at = timeRuleDue(rule, fieldsOf(lead.fieldsJson), timeZone);
        return at !== null && at <= now.getTime() ? [{ lead, at }] : [];
      });
      const done = due.length ? await this.alreadyRun(stage, rule, due) : new Set<string>();
      for (const { lead, at } of due) {
        if (done.has(lead.id)) continue;
        try {
          const ran = target ? await this.move(stage, target.id, rule, lead, at, now) : await this.task(stage, rule, lead, at, now);
          if (!ran) continue;
          if (target) tick.moved += 1;
          else tick.tasks += 1;
          void this.events.publish(stage.tenantId, `lead:${lead.id}`, target ? 'stage_changed' : 'updated', { lead_id: lead.id });
        } catch (error) {
          // One lead that cannot be written must not stop the rest; it is tried again next hour.
          this.log.error(`time-rules: lead ${lead.id} not handled: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (batch.length < BATCH) return;
      after = batch.at(-1)!.id;
    }
  }

  /** The leads of a batch this rule has already acted on for the date their field holds now. */
  private async alreadyRun(stage: RuleStage, rule: TimeRule, due: ReadonlyArray<{ lead: RuleLead; at: number }>): Promise<Set<string>> {
    if (rule.action === 'task') {
      const keys = new Map(due.map(({ lead, at }) => [taskKey(lead.id, stage.id, at), lead.id]));
      const tasks = await adminDb.leadTask.findMany({ where: { tenantId: stage.tenantId, dedupeKey: { in: [...keys.keys()] } }, select: { dedupeKey: true } });
      return new Set(tasks.map((t) => keys.get(t.dedupeKey!)!));
    }
    const reasons = new Map(due.map(({ lead, at }) => [lead.id, moveReason(rule, at)]));
    const moves = await adminDb.stageHistory.findMany({ where: { leadId: { in: [...reasons.keys()] }, fromStageId: stage.id, decision: 'time_rule' }, select: { leadId: true, reason: true } });
    return new Set(moves.filter((m) => m.reason === reasons.get(m.leadId)).map((m) => m.leadId));
  }

  /** False when the task was already there. */
  private task(stage: RuleStage, rule: TimeRule, lead: RuleLead, due: number, now: Date): Promise<boolean> {
    return adminDb.$transaction(async (tx) => {
      const title = ruleTaskTitle(rule.task_template, { lead_name: leadName(lead), stage: stage.name });
      const made = await tx.leadTask.createMany({
        data: [{ tenantId: lead.tenantId, leadId: lead.id, title, dueAt: now, assigneeUserId: lead.ownerUserId, origin: 'time_rule', dedupeKey: taskKey(lead.id, stage.id, due) }],
        skipDuplicates: true,
      });
      if (made.count !== 1) return false;
      // Only a lead still at the stage: one that moved on since it was read keeps what its new stage set.
      await tx.lead.updateMany({ where: { id: lead.id, stageId: stage.id, status: 'open' }, data: { nextActionType: 'task', nextActionAt: now } });
      await tx.leadActivity.create({
        data: { tenantId: lead.tenantId, leadId: lead.id, type: 'task', actorType: 'system', payloadJson: json({ origin: 'time_rule', title, field: rule.field, after_hours: rule.after_hours, due_at: new Date(due).toISOString(), stage_id: stage.id }) },
      });
      return true;
    });
  }

  /** False when the lead left the stage in the meantime. The move itself is the claim. */
  private move(stage: RuleStage, toStageId: string, rule: TimeRule, lead: RuleLead, due: number, now: Date): Promise<boolean> {
    return adminDb.$transaction(async (tx) => {
      const claimed = await tx.lead.updateMany({
        where: { id: lead.id, stageId: stage.id, status: 'open', deletedAt: null },
        data: { stageId: toStageId, enteredStageAt: now, touchesInStage: 0, stuck: false, stuckSince: null, stuckBlocker: null, stuckActionTaken: null, nextActionType: 'none', nextActionAt: null },
      });
      if (claimed.count !== 1) return false;
      const reason = moveReason(rule, due);
      await tx.stageHistory.create({
        data: { tenantId: lead.tenantId, leadId: lead.id, funnelId: lead.funnelId, fromStageId: stage.id, toStageId, decision: 'time_rule', reason, actorType: 'system' },
      });
      await tx.leadActivity.create({
        data: { tenantId: lead.tenantId, leadId: lead.id, type: 'stage', actorType: 'system', payloadJson: json({ decision: 'time_rule', from_stage_id: stage.id, to_stage_id: toStageId, field: rule.field, after_hours: rule.after_hours, due_at: new Date(due).toISOString() }) },
      });
      return true;
    });
  }

  // ------------------------------------------------------------------ hand-offs

  async runHandoffs(now = new Date()): Promise<HandoffsTick> {
    const tick: HandoffsTick = { workspaces: 0, not_in_plan: 0, examined: 0, handed_off: 0, refused: {} };
    const [funnels, scheduled, handingOff] = await Promise.all([
      adminDb.funnel.findMany({ where: { status: 'active', handoffRulesJson: { not: [] } }, select: { id: true, tenantId: true, handoffRulesJson: true } }),
      adminDb.lead.findMany({
        where: { status: 'open', stuck: true, stuckActionTaken: 'handoff_scheduled', nextActionType: 'handoff', nextActionAt: { lte: now }, deletedAt: null, funnel: { status: 'active' } },
        distinct: ['tenantId'],
        select: { tenantId: true },
      }),
      adminDb.stage.findMany({ where: HANDOFF_STAGE, distinct: ['tenantId'], select: { tenantId: true } }),
    ]);
    const tenants = new Set([...funnels.map((f) => f.tenantId), ...scheduled.map((l) => l.tenantId), ...handingOff.map((s) => s.tenantId)]);

    for (const tenantId of tenants) {
      try {
        const limits = await this.limitsIfOn(tenantId);
        if (!limits) continue;
        if (!limits.handoff_rules) {
          tick.not_in_plan += 1;
          continue;
        }
        tick.workspaces += 1;
        for (const funnel of funnels.filter((f) => f.tenantId === tenantId)) {
          const rules = z.array(funnelHandoffRule).catch([]).parse(funnel.handoffRulesJson);
          if (rules.length) await this.runFunnelRules(funnel.id, tenantId, rules, limits, now, tick);
        }
        await this.runStuckHandoffs(tenantId, limits, now, tick);
        await this.runStageHandoffs(tenantId, limits, now, tick);
      } catch (error) {
        this.log.error(`handoffs: workspace ${tenantId} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return tick;
  }

  /** Closed leads sitting at a stage a funnel rule starts from (CRM §5.5). */
  private async runFunnelRules(funnelId: string, tenantId: string, rules: readonly FunnelHandoffRule[], limits: LeadLimits, now: Date, tick: HandoffsTick): Promise<void> {
    const fromStages = [...new Set(rules.map((r) => r.from_stage_id))];
    let after: string | undefined;
    for (;;) {
      const batch: ClosedLead[] = await adminDb.lead.findMany({
        where: { tenantId, funnelId, stageId: { in: fromStages }, status: { in: ['won', 'lost'] }, deletedAt: null, ...(after ? { id: { gt: after } } : {}) },
        include: { contact: { select: { phoneE164: true } } },
        orderBy: { id: 'asc' },
        take: BATCH,
      });
      tick.examined += batch.length;
      const due = batch.flatMap((lead) => {
        const rule = dueHandoffRule(rules, { stage_id: lead.stageId, status: lead.status, lost_reason: lead.lostReason, entered_stage_at: lead.enteredStageAt }, now);
        return rule ? [{ lead, rule }] : [];
      });
      // A lead somebody already followed, by a hand-off or by coming back in an import, is finished with.
      const followed = due.length ? new Set((await adminDb.lead.findMany({ where: { previousLeadId: { in: due.map((d) => d.lead.id) } }, select: { previousLeadId: true } })).map((l) => l.previousLeadId)) : new Set<string | null>();
      for (const { lead, rule } of due) {
        if (followed.has(lead.id)) continue;
        await this.attempt(tick, lead, () =>
          this.handOff(lead, { funnelId: rule.to_funnel_id, stageId: rule.to_stage_id ?? null, via: 'funnel_rule', limits, now, still: { stageId: lead.stageId, status: lead.status } }),
        );
      }
      if (batch.length < BATCH) return;
      after = batch.at(-1)!.id;
    }
  }

  /** Stuck leads whose stage playbook said "hand off after N days", now that the days have passed (CRM §5.7). */
  private async runStuckHandoffs(tenantId: string, limits: LeadLimits, now: Date, tick: HandoffsTick): Promise<void> {
    let after: string | undefined;
    for (;;) {
      const batch = await adminDb.lead.findMany({
        where: { tenantId, status: 'open', stuck: true, stuckActionTaken: 'handoff_scheduled', nextActionType: 'handoff', nextActionAt: { lte: now }, deletedAt: null, funnel: { status: 'active' }, ...(after ? { id: { gt: after } } : {}) },
        include: { contact: { select: { phoneE164: true } }, stage: { select: { stuckPlaybookJson: true } } },
        orderBy: { id: 'asc' },
        take: BATCH,
      });
      tick.examined += batch.length;
      for (const lead of batch) {
        // The playbook as it reads today: a target removed since the flag was raised hands nothing off.
        const playbook = stuckPlaybook.safeParse(lead.stage.stuckPlaybookJson);
        const funnelId = playbook.success && playbook.data.action === 'handoff' ? playbook.data.handoff_funnel_id : null;
        if (!funnelId) {
          tick.refused.target_gone = (tick.refused.target_gone ?? 0) + 1;
          continue;
        }
        await this.attempt(tick, lead, () => this.handOff(lead, { funnelId, stageId: null, via: 'stuck_playbook', limits, now, still: { stageId: lead.stageId, status: 'open' } }));
      }
      if (batch.length < BATCH) return;
      after = batch.at(-1)!.id;
    }
  }

  /**
   * Open leads sitting at a stage whose call behaviour is "hand off to funnel X" (CRM §5.4). The
   * daily sweep is what catches a lead however it got there: by hand, by a time rule, by an import.
   */
  private async runStageHandoffs(tenantId: string, limits: LeadLimits, now: Date, tick: HandoffsTick): Promise<void> {
    let after: string | undefined;
    for (;;) {
      const batch = await adminDb.lead.findMany({
        where: { tenantId, status: 'open', deletedAt: null, funnel: { status: 'active' }, stage: HANDOFF_STAGE, ...(after ? { id: { gt: after } } : {}) },
        include: { contact: { select: { phoneE164: true } }, stage: { select: { handoffFunnelId: true } } },
        orderBy: { id: 'asc' },
        take: BATCH,
      });
      // A lead stays at its stage once handed off, so most of a batch is finished with already.
      const followed = batch.length ? new Set((await adminDb.lead.findMany({ where: { previousLeadId: { in: batch.map((l) => l.id) } }, select: { previousLeadId: true } })).map((l) => l.previousLeadId)) : new Set<string | null>();
      for (const lead of batch) {
        if (followed.has(lead.id)) continue;
        tick.examined += 1;
        await this.attempt(tick, lead, () => this.handOff(lead, { funnelId: lead.stage.handoffFunnelId!, stageId: null, via: 'stage_behaviour', limits, now, still: { stageId: lead.stageId, status: 'open' } }));
      }
      if (batch.length < BATCH) return;
      after = batch.at(-1)!.id;
    }
  }

  /**
   * One lead that has just entered a stage, handed off now when that stage's call behaviour says
   * so, so a move made by a person or by a call does not wait for the daily sweep. The new
   * lead's id, null when the stage hands nothing off or the plan has no automatic hand-offs,
   * else why none was made.
   */
  async handOffOnEntry(leadId: string, now = new Date()): Promise<string | HandoffRefusal | null> {
    const lead = await adminDb.lead.findFirst({
      where: { id: leadId, status: 'open', deletedAt: null, funnel: { status: 'active' }, stage: HANDOFF_STAGE },
      include: { contact: { select: { phoneE164: true } }, stage: { select: { handoffFunnelId: true } } },
    });
    if (!lead) return null;
    const limits = await this.limitsIfOn(lead.tenantId);
    if (!limits?.handoff_rules) return null;
    const outcome = await this.handOff(lead, { funnelId: lead.stage.handoffFunnelId!, stageId: null, via: 'stage_behaviour', limits, now, still: { stageId: lead.stageId, status: 'open' } });
    if (!isRefusal(outcome)) {
      void this.events.publish(lead.tenantId, `lead:${lead.id}`, 'updated', { lead_id: lead.id });
      void this.events.publish(lead.tenantId, `lead:${outcome}`, 'created', { lead_id: outcome });
    }
    return outcome;
  }

  private async attempt(tick: HandoffsTick, lead: { id: string; tenantId: string }, run: () => Promise<string | HandoffRefusal>): Promise<void> {
    try {
      const outcome = await run();
      if (isRefusal(outcome)) {
        tick.refused[outcome] = (tick.refused[outcome] ?? 0) + 1;
        return;
      }
      tick.handed_off += 1;
      void this.events.publish(lead.tenantId, `lead:${lead.id}`, 'updated', { lead_id: lead.id });
      void this.events.publish(lead.tenantId, `lead:${outcome}`, 'created', { lead_id: outcome });
    } catch (error) {
      this.log.error(`handoffs: lead ${lead.id} not handed off: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The new lead's id, or why none was made. Every check the card's own "Hand off" makes, under the same lock. */
  private async handOff(
    lead: ClosedLead,
    to: { funnelId: string; stageId: string | null; via: 'funnel_rule' | 'stuck_playbook' | 'stage_behaviour'; limits: LeadLimits; now: Date; still: { stageId: string; status: string } },
  ): Promise<string | HandoffRefusal> {
    try {
      return await adminDb.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'leads:' + lead.tenantId}))`;
        const current = await tx.lead.findFirst({ where: { id: lead.id, deletedAt: null }, select: { stageId: true, status: true, stuckActionTaken: true } });
        if (!current || current.stageId !== to.still.stageId || current.status !== to.still.status) return 'changed';
        if (to.via === 'stuck_playbook' && current.stuckActionTaken !== 'handoff_scheduled') return 'changed';
        if (await tx.lead.findFirst({ where: { previousLeadId: lead.id }, select: { id: true } })) return 'already';

        const stageId = await this.targetStage(tx, lead, to.funnelId, to.stageId);
        if (!stageId) return 'target_gone';
        // A do-not-call person is never handed off: consent carries over, a refusal must too (CRM §5.5).
        if (await tx.dncEntry.findUnique({ where: { tenantId_e164: { tenantId: lead.tenantId, e164: lead.contact.phoneE164 } }, select: { id: true } })) return 'dnc';
        if (await tx.lead.findFirst({ where: { contactId: lead.contactId, funnelId: to.funnelId, deletedAt: null, status: { in: [...LIVE_STATUSES] } }, select: { id: true } })) return 'lead_exists';
        if ((await tx.lead.count({ where: { tenantId: lead.tenantId, ...STORED_LEAD } })) >= to.limits.max_leads) return 'no_room';

        const created = await createHandedOffLead(tx, { lead, funnelId: to.funnelId, stageId, actor: { type: 'system', via: to.via }, now: to.now });
        if (to.via !== 'funnel_rule') {
          // The person is worked in the other funnel from here on: this lead keeps its place and is no longer called.
          await tx.lead.update({ where: { id: lead.id }, data: { nextActionType: 'none', nextActionAt: null, dialPaused: true, ...(to.via === 'stuck_playbook' ? { stuckActionTaken: 'handed_off' } : {}) } });
          await tx.callQueue.updateMany({ where: { leadId: lead.id, state: 'queued' }, data: { state: 'cancelled', blockedReason: 'lead_changed' } });
        }
        return created;
      });
    } catch (error) {
      // Two runs past the schedule lock: the index kept the second lead out.
      if (isUniqueViolation(error)) return 'lead_exists';
      throw error;
    }
  }

  /** The stage the new lead starts at: the rule's when it is still an open stage of the target, else the target's entry stage. */
  private async targetStage(tx: Tx, lead: { tenantId: string; funnelId: string }, funnelId: string, stageId: string | null): Promise<string | null> {
    if (funnelId === lead.funnelId) return null;
    const funnel = await tx.funnel.findFirst({ where: { id: funnelId, tenantId: lead.tenantId, status: 'active' }, select: { entryStageId: true, stages: { where: { deletedAt: null, type: 'open' }, orderBy: { position: 'asc' }, select: { id: true } } } });
    if (!funnel) return null;
    const open = funnel.stages.map((s) => s.id);
    return open.find((id) => id === stageId) ?? open.find((id) => id === funnel.entryStageId) ?? open[0] ?? null;
  }

  /** The plan's Leads limits as they are now, or null for a workspace whose Leads is switched off. */
  private async limitsIfOn(tenantId: string): Promise<LeadLimits | null> {
    if ((await this.config.flagsFor(tenantId)).flags.leads !== true) return null;
    return this.config.leadLimitsFor(tenantId);
  }
}

/** An open stage that hands its leads off and says where to. */
const HANDOFF_STAGE = { type: 'open', deletedAt: null, callBehaviour: 'handoff', handoffFunnelId: { not: null } } as const;

const REFUSALS: readonly string[] = ['already', 'changed', 'target_gone', 'dnc', 'lead_exists', 'no_room'] satisfies HandoffRefusal[];
const isRefusal = (value: string): value is HandoffRefusal => REFUSALS.includes(value);

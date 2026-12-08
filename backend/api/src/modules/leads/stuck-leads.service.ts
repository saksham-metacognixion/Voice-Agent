import { Injectable, Logger } from '@nestjs/common';
import { Prisma, adminDb } from '@portal/db';
import { type StuckPlaybook, type StuckVerdict, captureField, stuckBlocker, stuckPlaybook, stuckTaskTitle, stuckVerdict } from '@portal/schemas';
import { z } from 'zod';
import { PlatformConfigService } from '../config';
import { EventsService } from '../events';
import { NotificationsFeedService } from '../notifications';

/** Leads read per round trip. */
const BATCH = 500;
const DAY_MS = 86_400_000;

/** What the playbook did, as `leads.stuck_action_taken` keeps it. */
export type StuckAction = 'none' | 'task' | 'mark_lost' | 'handoff_scheduled' | 'handoff_not_in_plan' | 'retry_alternate';

/**
 * Why a `mark_lost` playbook closed nothing (ADR 0053 §12). Lost means a person decided, so
 * the system does not close a lead somebody placed by hand (CRM §5.5: a manual move pauses
 * automatic movement until the next touch), nor one nobody has spoken to at this stage: a
 * lead waiting in a list or holding a dated callback has gone quiet on our side, not theirs.
 */
export type LostWithheld = 'manual_hold' | 'no_conversation';

export function lostWithheld(lead: { manualHold: boolean; touchesInStage: number }): LostWithheld | null {
  if (lead.manualHold) return 'manual_hold';
  if (lead.touchesInStage === 0) return 'no_conversation';
  return null;
}

export interface StuckTick {
  workspaces: number;
  examined: number;
  flagged: number;
  tasks: number;
  lost: number;
  alerts: number;
}

type Candidate = Prisma.LeadGetPayload<{ include: { stage: true; funnel: { select: { stuckTouches: true; stuckDays: true; status: true } }; contact: { select: { firstName: true; lastName: true; company: true } } } }>;

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

function fieldsOf(value: unknown): Record<string, { value?: unknown }> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, { value?: unknown }>) : {};
}

function playbookOf(value: unknown): StuckPlaybook | null {
  const parsed = stuckPlaybook.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The words a task carries for what the lead is stuck on; empty when there is nothing specific. */
function blockerWords(verdict: StuckVerdict): string {
  return verdict.reason === 'missing_field' ? `no ${verdict.field.replace(/_/g, ' ')} yet` : '';
}

function leadName(lead: Candidate): string {
  const person = [lead.contact.firstName, lead.contact.lastName].filter(Boolean).join(' ');
  return person || lead.contact.company || 'this lead';
}

/**
 * CRM §5.7 and §14.5 `stuck-detector` (ADR 0053 §12): flags open leads that have sat at a
 * stage too long, or been spoken to without getting further, and runs the stage's stuck
 * playbook once as the flag is raised. Crosses workspaces, so it runs on `adminDb`.
 *
 * The flag is the claim: a conditional update on `stuck = false` at the same stage. A tick
 * that runs twice, or two workers past the schedule lock, flag a lead once and run its
 * playbook once.
 */
@Injectable()
export class StuckLeadsService {
  private readonly log = new Logger(StuckLeadsService.name);

  constructor(
    private readonly config: PlatformConfigService,
    private readonly events: EventsService,
    private readonly feed: NotificationsFeedService,
  ) {}

  async detect(now = new Date()): Promise<StuckTick> {
    const tick: StuckTick = { workspaces: 0, examined: 0, flagged: 0, tasks: 0, lost: 0, alerts: 0 };
    const tenants = await adminDb.lead.findMany({ where: { status: 'open', stuck: false, deletedAt: null }, distinct: ['tenantId'], select: { tenantId: true } });
    for (const { tenantId } of tenants) {
      // One workspace that cannot be read must not cost the others their tick.
      try {
        // A workspace whose Leads was switched off keeps its rows and is left alone.
        if ((await this.config.flagsFor(tenantId)).flags.leads !== true) continue;
        tick.workspaces += 1;
        await this.detectIn(tenantId, now, tick);
      } catch (error) {
        this.log.error(`stuck-detector: workspace ${tenantId} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return tick;
  }

  private async detectIn(tenantId: string, now: Date, tick: StuckTick): Promise<void> {
    let flagged = 0;
    try {
      await this.scan(tenantId, now, tick, () => (flagged += 1));
    } finally {
      // Whatever was flagged before a failure is still announced: the next tick no longer counts those leads.
      if (flagged > 0) {
        try {
          if (await this.alert(tenantId, flagged, now)) tick.alerts += 1;
        } catch (error) {
          this.log.error(`stuck-detector: workspace ${tenantId} flagged ${flagged} leads and the bell row was not written: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  private async scan(tenantId: string, now: Date, tick: StuckTick, onFlagged: () => void): Promise<void> {
    let after: string | undefined;
    for (;;) {
      const batch: Candidate[] = await adminDb.lead.findMany({
        where: { tenantId, status: 'open', stuck: false, deletedAt: null, stage: { type: 'open', deletedAt: null }, funnel: { status: 'active' }, ...(after ? { id: { gt: after } } : {}) },
        include: { stage: true, funnel: { select: { stuckTouches: true, stuckDays: true, status: true } }, contact: { select: { firstName: true, lastName: true, company: true } } },
        orderBy: { id: 'asc' },
        take: BATCH,
      });
      for (const lead of batch) {
        tick.examined += 1;
        const verdict = stuckVerdict({
          stage: { type: lead.stage.type, stuck_touches: lead.stage.stuckTouches, stuck_days: lead.stage.stuckDays, capture_fields: z.array(captureField).catch([]).parse(lead.stage.captureFieldsJson) },
          funnel: { stuck_touches: lead.funnel.stuckTouches, stuck_days: lead.funnel.stuckDays },
          lead: { touches_in_stage: lead.touchesInStage, entered_stage_at: lead.enteredStageAt, fields: fieldsOf(lead.fieldsJson) },
          now,
        });
        if (!verdict) continue;
        try {
          const action = await this.flag(lead, verdict, now);
          if (!action) continue;
          onFlagged();
          tick.flagged += 1;
          if (action === 'task') tick.tasks += 1;
          if (action === 'mark_lost') tick.lost += 1;
          void this.events.publish(tenantId, `lead:${lead.id}`, action === 'mark_lost' ? 'stage_changed' : 'updated', { lead_id: lead.id });
        } catch (error) {
          // One lead that cannot be written must not stop the rest; it is tried again next hour.
          this.log.error(`stuck-detector: lead ${lead.id} not flagged: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (batch.length < BATCH) return;
      after = batch.at(-1)!.id;
    }
  }

  /** The action taken, or null when the lead moved or was flagged by someone else in the meantime. */
  private async flag(lead: Candidate, verdict: StuckVerdict, now: Date): Promise<StuckAction | null> {
    const playbook = playbookOf(lead.stage.stuckPlaybookJson);
    // The plan the workspace is on now, asked only when the playbook needs it (ADR 0053 §11).
    const handoffAllowed = playbook?.action === 'handoff' ? (await this.config.leadLimitsFor(lead.tenantId)).handoff_rules : false;

    return adminDb.$transaction(async (tx) => {
      const claimed = await tx.lead.updateMany({
        where: { id: lead.id, stuck: false, status: 'open', stageId: lead.stageId, deletedAt: null },
        data: { stuck: true, stuckSince: now, stuckBlocker: stuckBlocker(verdict) },
      });
      if (claimed.count !== 1) return null;

      const action = await this.runPlaybook(tx, lead, verdict, playbook, handoffAllowed, now);
      // A lead marked lost has left the stage it was stuck at: the flag goes, the history stays.
      await tx.lead.update({ where: { id: lead.id }, data: action === 'mark_lost' ? { stuck: false, stuckSince: null, stuckBlocker: null, stuckActionTaken: null } : { stuckActionTaken: action } });
      await tx.leadActivity.create({
        data: {
          tenantId: lead.tenantId,
          leadId: lead.id,
          type: 'stuck',
          actorType: 'system',
          payloadJson: json({
            reason: verdict.reason,
            field: verdict.reason === 'missing_field' ? verdict.field : null,
            days: verdict.reason === 'days' ? verdict.days : null,
            touches_in_stage: lead.touchesInStage,
            stage_id: lead.stageId,
            action,
            mark_lost_withheld: playbook?.action === 'mark_lost' && action === 'none' ? lostWithheld(lead) : null,
            alternate_approach: action === 'retry_alternate' ? (playbook?.alternate_approach ?? null) : null,
            handoff_funnel_id: action === 'handoff_scheduled' ? (playbook?.handoff_funnel_id ?? null) : null,
          }),
        },
      });
      return action;
    });
  }

  private async runPlaybook(tx: Prisma.TransactionClient, lead: Candidate, verdict: StuckVerdict, playbook: StuckPlaybook | null, handoffAllowed: boolean, now: Date): Promise<StuckAction> {
    switch (playbook?.action) {
      case 'task': {
        const title = stuckTaskTitle(playbook.task_template, { lead_name: leadName(lead), stage: lead.stage.name, blocker: blockerWords(verdict) });
        await tx.leadTask.createMany({
          data: [{ tenantId: lead.tenantId, leadId: lead.id, title, assigneeUserId: lead.ownerUserId, origin: 'stuck', dedupeKey: `stuck:${lead.id}:${lead.stageId}:${lead.enteredStageAt.toISOString()}` }],
          skipDuplicates: true,
        });
        await tx.lead.update({ where: { id: lead.id }, data: { nextActionType: 'task' } });
        return 'task';
      }
      case 'mark_lost': {
        // Flag only: the bell row and the board show it, and a person decides.
        if (lostWithheld(lead)) return 'none';
        const lost = await tx.stage.findFirst({ where: { funnelId: lead.funnelId, type: 'lost', deletedAt: null }, select: { id: true } });
        if (!lost) return 'none';
        // No lost reason of CRM §5.5 says "went quiet at a stage", so it is `other` and the history row says why.
        const reason = verdict.reason === 'missing_field' ? `Stuck: ${blockerWords(verdict)} after ${lead.touchesInStage} conversations` : verdict.reason === 'touches' ? `Stuck: ${lead.touchesInStage} conversations at this stage` : `Stuck: ${verdict.days} days at this stage`;
        await tx.lead.update({
          where: { id: lead.id },
          data: { stageId: lost.id, status: 'lost', lostReason: 'other', enteredStageAt: now, touchesInStage: 0, nextActionType: 'none', nextActionAt: null },
        });
        await tx.callQueue.updateMany({ where: { leadId: lead.id, state: 'queued' }, data: { state: 'cancelled' } });
        await tx.stageHistory.create({
          data: { tenantId: lead.tenantId, leadId: lead.id, funnelId: lead.funnelId, fromStageId: lead.stageId, toStageId: lost.id, decision: 'lost', reason, lostReason: 'other', actorType: 'system' },
        });
        return 'mark_lost';
      }
      case 'handoff': {
        if (!handoffAllowed || !playbook.handoff_funnel_id) return 'handoff_not_in_plan';
        // Only the date is kept: the daily `handoffs` job makes the new lead, and asks the plan again when it does.
        await tx.lead.update({ where: { id: lead.id }, data: { nextActionType: 'handoff', nextActionAt: new Date(now.getTime() + (playbook.after_days ?? 0) * DAY_MS) } });
        return 'handoff_scheduled';
      }
      case 'retry_alternate':
        // A note for the dialer, which does not exist yet: nothing is queued.
        return 'retry_alternate';
      default:
        return 'none';
    }
  }

  /** One bell row per workspace per hour, however many leads the tick flagged. No email. */
  private async alert(tenantId: string, count: number, now: Date): Promise<boolean> {
    const hour = now.toISOString().slice(0, 13);
    const { recorded } = await this.feed.record({ workspaceId: tenantId, kind: 'leads_stuck', dedupeKey: `leads_stuck:${tenantId}:${hour}`, payload: { count } });
    return recorded;
  }
}

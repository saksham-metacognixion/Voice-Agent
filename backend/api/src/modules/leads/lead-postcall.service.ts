import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, adminDb, isUniqueViolation } from '@portal/db';
import { CONSENT_SUGGESTION_DAYS, type ConsentEvidence, type JudgedStageDecision, type ModelCallReading, captureField, consentEvidence, judgeDecision, ruleTaskTitle } from '@portal/schemas';
import { z } from 'zod';
import { maskNumber } from '../../common/mask';
import { PlatformConfigService } from '../config';
import { EventsService } from '../events';
import { PROMPT_PROVIDER, type PromptProvider, type ProviderResult, isProviderError } from '../prompting/providers';
import { CALL_READING_SYSTEM_PROMPT, buildCallReadingPrompt } from './call-reading';
import { STORED_LEAD } from './funnels.service';
import { LeadRulesService } from './lead-rules.service';
import { LIVE_STATUSES, readFields } from './lead-view';
import { AUTO_APPLY_FLAG, CONSENT_SUGGESTIONS_FLAG, callSkipped, conversationHappened, heldDecision, mergeCallFields, otherParty } from './postcall.rules';

/** CRM §14.4's budget for the read. */
const READ_TIMEOUT_MS = 20_000;
const DNC_REASON = 'Asked on a call not to be contacted again.';

export type PostcallSkip = 'no_call' | 'processed' | 'test' | 'not_phone' | 'declined' | 'purged' | 'leads_off' | 'workspace_paused' | 'no_lead';

export type PostcallOutcome =
  | { outcome: 'skipped'; why: PostcallSkip }
  /** The call is on the lead's timeline and nothing was judged: nobody spoke, or the lead is closed. */
  | { outcome: 'recorded'; leadId: string; why: 'no_conversation' | 'closed_lead' }
  /** The model could not be asked. The card says so and the lead waits for a person. */
  | { outcome: 'failed'; leadId: string }
  | { outcome: 'processed'; leadId: string; created: boolean; decision: JudgedStageDecision['decision']; result: 'moved' | 'review' | 'nothing'; held: boolean };

const CALL_SELECT = {
  id: true,
  tenantId: true,
  isTest: true,
  channel: true,
  direction: true,
  status: true,
  fromNumber: true,
  toNumber: true,
  transcriptText: true,
  durationS: true,
  creditsCharged: true,
  endedAt: true,
  purgedAt: true,
  leadId: true,
  leadProcessedAt: true,
} as const;
type CallRow = Prisma.CallGetPayload<{ select: typeof CALL_SELECT }>;

const LEAD_INCLUDE = {
  contact: { select: { firstName: true, lastName: true, company: true, phoneE164: true } },
  funnel: { select: { id: true, name: true, status: true, autoApplyThreshold: true, stages: { where: { deletedAt: null }, orderBy: { position: 'asc' as const } } } },
} as const;
type LeadRow = Prisma.LeadGetPayload<{ include: typeof LEAD_INCLUDE }>;
type StageRow = LeadRow['funnel']['stages'][number];
type Tx = Prisma.TransactionClient;

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;
const isLive = (status: string): boolean => (LIVE_STATUSES as readonly string[]).includes(status);

function leadName(lead: LeadRow): string {
  const person = [lead.contact.firstName, lead.contact.lastName].filter(Boolean).join(' ');
  return person || lead.contact.company || 'this lead';
}

function stageForJudge(stage: StageRow) {
  return {
    id: stage.id,
    key: stage.key,
    type: stage.type,
    name: stage.name,
    agent_goal: stage.agentGoal,
    exit_criterion: stage.exitCriterion,
    capture_fields: z.array(captureField).catch([]).parse(stage.captureFieldsJson),
  };
}

/**
 * CRM §9 and §14.4 `lead-postcall` (ADR 0053 §16): after a call with a lead on the other end,
 * the transcript is read once by the generation model, `judgeDecision` decides what that
 * reading is worth, and the card, the stage and the timeline are written in one transaction.
 *
 * It moves no credits and is never in the call path. Exactly-once is `calls.lead_processed_at`,
 * set by the transaction that writes everything else: a replayed `call_analyzed` finds it set.
 * Crosses workspaces (the workspace is known only from the call), so it runs on `adminDb`.
 */
@Injectable()
export class LeadPostcallService {
  private readonly log = new Logger(LeadPostcallService.name);

  constructor(
    private readonly config: PlatformConfigService,
    private readonly events: EventsService,
    private readonly rules: LeadRulesService,
    @Inject(PROMPT_PROVIDER) private readonly provider: PromptProvider,
  ) {}

  /** `lastAttempt` false = a model failure is thrown for the queue to retry instead of being written on the card. */
  async process(callId: string, opts: { lastAttempt?: boolean; now?: Date } = {}): Promise<PostcallOutcome> {
    const now = opts.now ?? new Date();
    const call = await adminDb.call.findUnique({ where: { id: callId }, select: CALL_SELECT });
    const skip = callSkipped(call);
    if (!call || skip) return { outcome: 'skipped', why: skip ?? 'no_call' };

    const { flags } = await this.config.flagsFor(call.tenantId);
    if (flags.leads !== true) return { outcome: 'skipped', why: 'leads_off' };
    const tenant = await adminDb.tenant.findUnique({ where: { id: call.tenantId }, select: { pausedAt: true } });
    if (!tenant || tenant.pausedAt) return { outcome: 'skipped', why: 'workspace_paused' };

    const talked = conversationHappened(call.transcriptText);
    const found = await this.leadFor(call, talked, now);
    if (!found) return { outcome: 'skipped', why: 'no_lead' };
    const lead = await adminDb.lead.findFirst({ where: { id: found.leadId, tenantId: call.tenantId, deletedAt: null }, include: LEAD_INCLUDE });
    if (!lead) return { outcome: 'skipped', why: 'no_lead' };

    const stage = lead.funnel.stages.find((s) => s.id === lead.stageId);
    if (!talked) return this.recordOnly(call, lead, 'no_conversation', now);
    if (!stage || stage.type !== 'open' || !isLive(lead.status) || lead.funnel.status !== 'active') return this.recordOnly(call, lead, 'closed_lead', now);

    // The model is asked with no connection held; everything it says passes `judgeDecision`.
    const transcript = call.transcriptText!;
    const stages = lead.funnel.stages.map(stageForJudge);
    let read: ProviderResult<ModelCallReading>;
    try {
      if (await this.config.killSwitch('pause_generation')) throw new ReadUnavailable('generation is paused');
      if (!this.provider.configured) throw new ReadUnavailable('the prompt provider has no credentials');
      read = await this.provider.readCall({
        system: CALL_READING_SYSTEM_PROMPT,
        user: buildCallReadingPrompt({ funnelName: lead.funnel.name, stages, currentStageKey: stage.key, transcript }),
        transcript,
        currentStageKey: stage.key,
        stageKeys: stages.map((s) => s.key),
        timeoutMs: READ_TIMEOUT_MS,
      });
    } catch (error) {
      if (!(error instanceof ReadUnavailable) && !isProviderError(error)) throw error;
      // The provider's words stay in the log; the transcript is in neither.
      this.log.warn(`lead-postcall ${call.id}: the call was not read: ${error.message.slice(0, 300)}`);
      if (opts.lastAttempt === false) throw error;
      return this.recordFailure(call, lead, now);
    }

    const reading = read.value;
    const judged = judgeDecision({
      stages,
      current_stage_id: stage.id,
      threshold: Number(lead.funnel.autoApplyThreshold),
      known_fields: readFields(lead.fieldsJson),
      reading,
      transcript,
    });
    const { decision, held } = heldDecision(judged.decision, flags[AUTO_APPLY_FLAG] === true);

    // Consent the caller gave on this call is only ever a suggestion for a member (ADR 0053 §18).
    const consent = flags[CONSENT_SUGGESTIONS_FLAG] === true ? consentEvidence(reading, transcript) : null;

    const written = await adminDb.$transaction((tx) => this.write(tx, { call, lead, stage, reading, decision, held, fieldUpdates: judged.field_updates, consent, now }));
    if (!written) return { outcome: 'skipped', why: 'processed' };

    this.log.log(
      `lead-postcall ${call.id}: read in ${read.latencyMs} ms (${read.usage?.input_tokens ?? '?'} in, ${read.usage?.output_tokens ?? '?'} out); ${reading.stage_decision.decision} → ${decision.decision} / ${written.result}${held ? ' (held: auto-apply is off)' : ''}`,
    );
    void this.events.publish(call.tenantId, `lead:${lead.id}`, found.created ? 'created' : written.result === 'moved' ? 'stage_changed' : 'updated', { lead_id: lead.id });
    if (written.handOff) {
      // The stage the lead has just entered hands its leads on (CRM §5.4). A refusal is the daily sweep's to try again.
      await this.rules.handOffOnEntry(lead.id, now).catch((e: unknown) => this.log.error(`lead-postcall ${call.id}: lead ${lead.id} not handed off: ${String(e)}`));
    }
    return { outcome: 'processed', leadId: lead.id, created: found.created, decision: decision.decision, result: written.result, held };
  }

  // ------------------------------------------------------------------ whose call it is

  /**
   * The lead a call belongs to (CRM §9.1, §14.6): the one a dial named, else the caller's live
   * lead, else a new one in the funnel that takes inbound callers. Null = nobody's.
   */
  private async leadFor(call: CallRow, talked: boolean, now: Date): Promise<{ leadId: string; created: boolean } | null> {
    if (call.leadId) return { leadId: call.leadId, created: false };
    const phone = otherParty(call);
    if (!phone) return null;

    const contact = await adminDb.contact.findUnique({ where: { tenantId_phoneE164: { tenantId: call.tenantId, phoneE164: phone } }, select: { id: true } });
    if (contact) {
      const live = await adminDb.lead.findMany({
        where: { contactId: contact.id, tenantId: call.tenantId, deletedAt: null, status: { in: [...LIVE_STATUSES] }, funnel: { status: 'active' } },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, status: true },
      });
      // An open lead before a parked one, the most recently touched first.
      const lead = live.find((l) => l.status === 'open') ?? live[0];
      if (lead) return { leadId: lead.id, created: false };
    }
    // A new lead only for a caller who spoke: a hang-up on the greeting is nobody to follow up.
    if (call.direction !== 'inbound' || !talked) return null;
    const leadId = await this.createFromInbound(call, phone, now);
    return leadId ? { leadId, created: true } : null;
  }

  /** "Create leads from inbound calls" (CRM §14.6): the caller enters the funnel that has it on, the default first. */
  private async createFromInbound(call: CallRow, phone: string, now: Date): Promise<string | null> {
    const funnel = await adminDb.funnel.findFirst({
      where: { tenantId: call.tenantId, status: 'active', createFromInbound: true },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      select: { id: true, entryStageId: true, stages: { where: { deletedAt: null, type: 'open' }, orderBy: { position: 'asc' }, select: { id: true } } },
    });
    const stageId = funnel?.stages.find((s) => s.id === funnel.entryStageId)?.id ?? funnel?.stages[0]?.id;
    if (!funnel || !stageId) return null;
    const limits = await this.config.leadLimitsFor(call.tenantId);

    const create = (tx: Tx) =>
      (async () => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'leads:' + call.tenantId}))`;
        await tx.contact.createMany({ data: [{ tenantId: call.tenantId, phoneE164: phone }], skipDuplicates: true });
        const contact = await tx.contact.findUniqueOrThrow({ where: { tenantId_phoneE164: { tenantId: call.tenantId, phoneE164: phone } }, select: { id: true } });
        const live = await tx.lead.findFirst({ where: { contactId: contact.id, funnelId: funnel.id, deletedAt: null, status: { in: [...LIVE_STATUSES] } }, select: { id: true } });
        if (live) return live.id;
        if ((await tx.lead.count({ where: { tenantId: call.tenantId, ...STORED_LEAD } })) >= limits.max_leads) return null;
        const previous = await tx.lead.findFirst({ where: { contactId: contact.id, funnelId: funnel.id, deletedAt: null, mergedIntoId: null }, orderBy: { createdAt: 'desc' }, select: { id: true } });
        // A person who rang us has not agreed to be rung back: no consent is recorded from the call alone.
        const lead = await tx.lead.create({
          data: { tenantId: call.tenantId, contactId: contact.id, funnelId: funnel.id, stageId, source: 'Inbound call', consentSource: 'none', previousLeadId: previous?.id ?? null, enteredStageAt: now },
          select: { id: true },
        });
        await tx.stageHistory.create({ data: { tenantId: call.tenantId, leadId: lead.id, funnelId: funnel.id, toStageId: stageId, decision: 'entry', callId: call.id, actorType: 'system' } });
        await tx.leadActivity.create({
          data: { tenantId: call.tenantId, leadId: lead.id, type: 'stage', callId: call.id, actorType: 'system', payloadJson: json({ decision: 'entry', via: 'inbound_call', to_stage_id: stageId, previous_lead_id: previous?.id ?? null }) },
        });
        return lead.id;
      })();

    try {
      const leadId = await adminDb.$transaction(create);
      if (!leadId) this.log.warn(`lead-postcall ${call.id}: no room for a new lead in workspace ${call.tenantId} (plan stores ${limits.max_leads})`);
      return leadId;
    } catch (error) {
      // Two calls from one person past the lock on different connections: the index kept the second lead out.
      if (!isUniqueViolation(error)) throw error;
      const lead = await adminDb.lead.findFirst({ where: { tenantId: call.tenantId, funnelId: funnel.id, contact: { phoneE164: phone }, deletedAt: null, status: { in: [...LIVE_STATUSES] } }, select: { id: true } });
      return lead?.id ?? null;
    }
  }

  // ------------------------------------------------------------------ what is written

  /** The claim: false when another run has already finished with this call. */
  private async claim(tx: Tx, call: CallRow, leadId: string, now: Date): Promise<boolean> {
    const claimed = await tx.call.updateMany({ where: { id: call.id, leadProcessedAt: null }, data: { leadProcessedAt: now, leadId } });
    return claimed.count === 1;
  }

  private callFacts(call: CallRow) {
    return { duration_s: call.durationS, credits: call.creditsCharged === null ? null : Number(call.creditsCharged) };
  }

  /** A call that is the lead's and decides nothing: it is on the timeline, and it is no touch. */
  private async recordOnly(call: CallRow, lead: LeadRow, why: 'no_conversation' | 'closed_lead', now: Date): Promise<PostcallOutcome> {
    const done = await adminDb.$transaction(async (tx) => {
      if (!(await this.claim(tx, call, lead.id, now))) return false;
      await tx.lead.update({ where: { id: lead.id }, data: { lastCallAt: call.endedAt ?? now, ...(why === 'no_conversation' ? { lastOutcome: 'no_conversation' } : {}) } });
      await tx.leadActivity.create({ data: { tenantId: call.tenantId, leadId: lead.id, type: 'call', callId: call.id, actorType: 'system', payloadJson: json({ outcome: why, ...this.callFacts(call) }) } });
      return true;
    });
    if (!done) return { outcome: 'skipped', why: 'processed' };
    void this.events.publish(call.tenantId, `lead:${lead.id}`, 'updated', { lead_id: lead.id });
    return { outcome: 'recorded', leadId: lead.id, why };
  }

  /**
   * CRM §14.4: "on failure the call is marked 'Processing failed' on the card and queued for
   * manual review". The call is not claimed, so replaying its `call_analyzed` reads it again.
   */
  private async recordFailure(call: CallRow, lead: LeadRow, now: Date): Promise<PostcallOutcome> {
    await adminDb.$transaction(async (tx) => {
      await tx.call.updateMany({ where: { id: call.id, leadId: null }, data: { leadId: lead.id } });
      await tx.lead.update({ where: { id: lead.id }, data: { needsReview: true, lastCallAt: call.endedAt ?? now } });
      await tx.leadActivity.create({ data: { tenantId: call.tenantId, leadId: lead.id, type: 'call', callId: call.id, actorType: 'system', payloadJson: json({ outcome: 'reached', processing: 'failed', ...this.callFacts(call) }) } });
    });
    void this.events.publish(call.tenantId, `lead:${lead.id}`, 'updated', { lead_id: lead.id });
    return { outcome: 'failed', leadId: lead.id };
  }

  /** Everything a read call changes, in one transaction. Null when the call was already processed. */
  private async write(
    tx: Tx,
    input: { call: CallRow; lead: LeadRow; stage: StageRow; reading: ModelCallReading; decision: JudgedStageDecision; held: boolean; fieldUpdates: Parameters<typeof mergeCallFields>[1]; consent: ConsentEvidence | null; now: Date },
  ): Promise<{ result: 'moved' | 'review' | 'nothing'; handOff: boolean } | null> {
    const { call, lead, stage, reading, decision, held, now } = input;
    if (!(await this.claim(tx, call, lead.id, now))) return null;

    // The row is held to the end: a move made by a person while the model was reading is seen here, and wins.
    await tx.$queryRaw`SELECT 1 FROM "leads" WHERE "id" = ${lead.id}::uuid FOR UPDATE`;
    const fresh = await tx.lead.findUniqueOrThrow({ where: { id: lead.id } });
    const changed = fresh.deletedAt !== null || fresh.stageId !== stage.id || !isLive(fresh.status);
    const spoke = reading.attempt_outcome === 'reached' || reading.attempt_outcome === 'wrong_number';
    const base = { tenantId: call.tenantId, leadId: lead.id, callId: call.id };

    const merged = mergeCallFields(readFields(fresh.fieldsJson), input.fieldUpdates, call.id, now);
    const data: Prisma.LeadUncheckedUpdateInput = { lastCallAt: call.endedAt ?? now, lastOutcome: reading.attempt_outcome };
    if (merged.written.length) data.fieldsJson = json(merged.fields);
    if (spoke) {
      data.touches = { increment: 1 };
      data.touchesInStage = { increment: 1 };
      // "Until the next touch" (CRM §5.5): this conversation is the touch that ends a manual hold.
      data.manualHold = false;
      // A parked lead who is on the phone is reachable again (ADR 0053 §7).
      if (!changed && reading.attempt_outcome === 'reached' && fresh.status !== 'open') data.status = 'open';
    }

    const dnc = decision.adjustments.some((a) => a.kind === 'dnc_requested');
    if (dnc) await this.recordDnc(tx, call, lead);

    const target = decision.to_stage_id ? lead.funnel.stages.find((s) => s.id === decision.to_stage_id) : undefined;
    const moves = !changed && decision.outcome === 'apply' && (decision.decision === 'advance' || decision.decision === 'lost') && target !== undefined;
    let result: 'moved' | 'review' | 'nothing' = 'nothing';
    let handOff = false;

    if (moves && target) {
      result = 'moved';
      Object.assign(data, { stageId: target.id, enteredStageAt: now, touchesInStage: 0, stuck: false, stuckSince: null, stuckBlocker: null, stuckActionTaken: null, needsReview: false, nextActionType: 'none', nextActionAt: null });
      if (decision.decision === 'lost') {
        Object.assign(data, { status: 'lost', lostReason: decision.lost_reason ?? 'other' });
        await tx.callQueue.updateMany({ where: { leadId: lead.id, state: 'queued' }, data: { state: 'cancelled', blockedReason: 'lead_changed' } });
      }
      // One history row per stage passed, so "ever reached" reads true of a skipped stage too (CRM §9.2 step 4).
      let from = stage.id;
      for (const skipped of decision.skipped_stage_ids) {
        await tx.stageHistory.create({ data: { ...base, funnelId: lead.funnelId, fromStageId: from, toStageId: skipped, decision: 'skip', actorType: 'ai' } });
        from = skipped;
      }
      await tx.stageHistory.create({
        data: { ...base, funnelId: lead.funnelId, fromStageId: from, toStageId: target.id, decision: decision.decision === 'lost' ? 'lost' : 'advance', confidence: decision.confidence, evidenceJson: json(decision.evidence), reason: decision.reason || null, lostReason: decision.decision === 'lost' ? (decision.lost_reason ?? 'other') : null, actorType: 'ai' },
      });
      await tx.leadActivity.create({
        data: { ...base, type: 'stage', actorType: 'ai', payloadJson: json({ decision: decision.decision, via: 'call', from_stage_id: stage.id, to_stage_id: target.id, skipped_stage_ids: decision.skipped_stage_ids, confidence: decision.confidence, evidence: decision.evidence, reason: decision.reason, lost_reason: decision.lost_reason }) },
      });
      // Any suggestion still waiting was about the stage the lead has now left.
      await tx.reviewItem.updateMany({ where: { leadId: lead.id, status: 'open' }, data: { status: 'overridden', resolvedAt: now, overrideToStageId: target.id } });

      // The next action comes from the stage entered (CRM §9.2 step 6). No dialer exists, so `auto_call` queues nothing.
      if (target.type === 'open' && target.callBehaviour === 'task') {
        const title = ruleTaskTitle(target.taskTemplate, { lead_name: leadName(lead), stage: target.name });
        const made = await tx.leadTask.createMany({
          data: [{ tenantId: call.tenantId, leadId: lead.id, title, dueAt: now, assigneeUserId: fresh.ownerUserId, origin: 'stage_rule', dedupeKey: `stage_rule:${lead.id}:${target.id}:${call.id}` }],
          skipDuplicates: true,
        });
        if (made.count === 1) {
          Object.assign(data, { nextActionType: 'task', nextActionAt: now });
          await tx.leadActivity.create({ data: { ...base, type: 'task', actorType: 'system', payloadJson: json({ origin: 'stage_rule', title, stage_id: target.id }) } });
        }
      }
      handOff = target.type === 'open' && target.callBehaviour === 'handoff' && target.handoffFunnelId !== null;
    } else if (!changed && decision.outcome === 'review') {
      result = 'review';
      data.needsReview = true;
      await tx.reviewItem.createMany({
        data: [{ ...base, suggestionJson: json({ ...decision, held_by: held ? 'auto_apply_off' : null }), exitCriterionSnapshot: stage.exitCriterion }],
        skipDuplicates: true,
      });
    }

    await tx.lead.update({ where: { id: lead.id }, data });
    const closing = moves && decision.decision === 'lost';
    if (input.consent && !dnc && !closing && fresh.deletedAt === null && isLive(fresh.status)) await this.suggestConsent(tx, call, lead, fresh.consentSource, input.consent, now);
    if (merged.written.length) {
      await tx.leadActivity.create({
        data: { ...base, type: 'field_update', actorType: 'ai', payloadJson: json({ via: 'call', fields: merged.written, unconfirmed: input.fieldUpdates.filter((u) => merged.written.includes(u.key) && !u.confirmed).map((u) => u.key) }) },
      });
    }
    await tx.leadActivity.create({
      data: {
        ...base,
        type: 'call',
        actorType: 'ai',
        payloadJson: json({
          outcome: reading.attempt_outcome,
          ...this.callFacts(call),
          summary: reading.summary,
          sentiment: reading.sentiment,
          objections: reading.objections,
          decision: { decision: decision.decision, outcome: changed ? 'nothing' : decision.outcome, to_stage_id: decision.to_stage_id, confidence: decision.confidence, evidence: decision.evidence, reason: decision.reason, lost_reason: decision.lost_reason, stuck_blocker: decision.stuck_blocker, adjustments: decision.adjustments },
          held_by: held ? 'auto_apply_off' : null,
          lead_changed: changed,
          fields_kept: merged.kept,
        }),
      },
    });
    return { result, handOff };
  }

  /**
   * What the caller agreed to on this call, left for a member to confirm or reject (ADR 0053
   * §18). **This grants nothing**: no consent record, no change to the lead's consent, nothing
   * queued. Nothing is suggested for a lead that already holds consent, a number on the
   * do-not-call list, or consent taken back since the call ended. One per call; a newer call's
   * suggestion replaces the one still waiting.
   */
  private async suggestConsent(tx: Tx, call: CallRow, lead: LeadRow, consentSource: string, evidence: ConsentEvidence, now: Date): Promise<void> {
    if (consentSource !== 'none') return;
    const callAt = call.endedAt ?? now;
    if (await tx.dncEntry.findUnique({ where: { tenantId_e164: { tenantId: call.tenantId, e164: lead.contact.phoneE164 } }, select: { id: true } })) return;
    if (await tx.consentRecord.findFirst({ where: { leadId: lead.id, kind: 'withdrawn', createdAt: { gte: callAt } }, select: { id: true } })) return;
    if (await tx.consentSuggestion.findUnique({ where: { callId: call.id }, select: { id: true } })) return;

    await tx.consentSuggestion.updateMany({ where: { leadId: lead.id, status: 'pending' }, data: { status: 'cancelled', cancelReason: 'superseded', resolvedAt: now } });
    const made = await tx.consentSuggestion.create({
      data: {
        tenantId: call.tenantId,
        leadId: lead.id,
        contactId: lead.contactId,
        callId: call.id,
        callAt,
        callerNumber: otherParty(call),
        agentQuestion: evidence.agent_question,
        callerWords: evidence.caller_words,
        expiresAt: new Date(now.getTime() + CONSENT_SUGGESTION_DAYS * 86_400_000),
      },
      select: { id: true },
    });
    // No call id on the row: the words live on the suggestion, and this line outlives the transcript.
    await tx.leadActivity.create({ data: { tenantId: call.tenantId, leadId: lead.id, type: 'consent', actorType: 'ai', payloadJson: json({ kind: 'suggested', suggestion_id: made.id }) } });
  }

  /**
   * "Consent withdrawal on a call → dnc within the same post-call job" (CRM §15): the number goes
   * on the workspace's do-not-call list, the withdrawal is recorded, and nothing queued for the
   * person survives. Written whatever else the call decided, and never held for a person.
   */
  private async recordDnc(tx: Tx, call: CallRow, lead: LeadRow): Promise<void> {
    const e164 = lead.contact.phoneE164;
    // The withdrawal and the lead's own consent first: the list's trigger then finds nothing left to withdraw for this lead.
    await tx.consentRecord.create({ data: { tenantId: call.tenantId, contactId: lead.contactId, leadId: lead.id, kind: 'withdrawn', source: 'call', capturedAt: call.endedAt, callId: call.id } });
    await tx.lead.update({ where: { id: lead.id }, data: { consentSource: 'none', consentAt: null } });
    const added = await tx.dncEntry.createMany({ data: [{ tenantId: call.tenantId, e164, source: 'lead', reason: DNC_REASON }], skipDuplicates: true });
    const leads = await tx.lead.findMany({ where: { contactId: lead.contactId, tenantId: call.tenantId }, select: { id: true } });
    await tx.callQueue.updateMany({ where: { leadId: { in: leads.map((l) => l.id) }, state: 'queued' }, data: { state: 'cancelled', blockedReason: 'dnc' } });
    if (added.count !== 1) return;
    await tx.leadActivity.create({ data: { tenantId: call.tenantId, leadId: lead.id, type: 'dnc', callId: call.id, actorType: 'ai', payloadJson: json({ reason: DNC_REASON }) } });
    await tx.auditLog.create({
      data: { tenantId: call.tenantId, actorUserId: null, action: 'dnc.added', targetType: 'lead', targetId: lead.id, metaJson: json({ number: maskNumber(e164), source: 'lead', by: 'post_call', call_id: call.id }) },
    });
  }
}

/** The model could not be asked, for a reason of ours rather than the provider's. */
class ReadUnavailable extends Error {}

import type { Prisma } from '@portal/db';
import { readFields } from './lead-view';

type Db = Prisma.TransactionClient;
const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

export interface HandoffSource {
  id: string;
  tenantId: string;
  contactId: string;
  funnelId: string;
  ownerUserId: string | null;
  source: string | null;
  consentSource: string;
  consentAt: Date | null;
  interestLevel: number | null;
  tags: string[];
  fieldsJson: unknown;
}

/** Who handed the lead off: a member from the card, or a rule the workspace wrote (a funnel rule, a stuck playbook, a stage's call behaviour). */
export type HandoffActor = { type: 'user'; userId: string } | { type: 'system'; via: 'funnel_rule' | 'stuck_playbook' | 'stage_behaviour' };

/**
 * The new lead of a hand-off (CRM §5.5): the same person in another funnel, with the card
 * and the consent carried over and the two leads linked both ways. The caller has already
 * checked the target, the do-not-call list and that the person has no live lead there.
 */
export async function createHandedOffLead(db: Db, input: { lead: HandoffSource; funnelId: string; stageId: string; actor: HandoffActor; note?: string | null; now?: Date }): Promise<string> {
  const { lead, actor } = input;
  const actorColumns = actor.type === 'user' ? { actorType: 'user', actorUserId: actor.userId } : { actorType: 'system' };
  const via = actor.type === 'system' ? { via: actor.via } : {};
  const created = await db.lead.create({
    data: {
      tenantId: lead.tenantId,
      contactId: lead.contactId,
      funnelId: input.funnelId,
      stageId: input.stageId,
      ownerUserId: lead.ownerUserId,
      source: lead.source,
      consentSource: lead.consentSource,
      consentAt: lead.consentAt,
      interestLevel: lead.interestLevel,
      tags: lead.tags,
      fieldsJson: json(readFields(lead.fieldsJson)),
      previousLeadId: lead.id,
      enteredStageAt: input.now ?? new Date(),
    },
    select: { id: true },
  });
  await db.stageHistory.create({ data: { tenantId: lead.tenantId, leadId: created.id, funnelId: input.funnelId, toStageId: input.stageId, decision: 'handoff', reason: input.note ?? null, ...actorColumns } });
  await db.leadActivity.createMany({
    data: [
      { tenantId: lead.tenantId, leadId: created.id, type: 'handoff', ...actorColumns, payloadJson: json({ from_lead_id: lead.id, from_funnel_id: lead.funnelId, to_stage_id: input.stageId, note: input.note ?? null, ...via }) },
      { tenantId: lead.tenantId, leadId: lead.id, type: 'handoff', ...actorColumns, payloadJson: json({ to_lead_id: created.id, to_funnel_id: input.funnelId, note: input.note ?? null, ...via }) },
    ],
  });
  return created.id;
}

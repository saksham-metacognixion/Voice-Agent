import { type Prisma, withWorkspace } from '@portal/db';
import { BACKFILL_PER_MINUTE, type HubSpotImportFailure, type HubSpotImportRun, type HubSpotImportStop, type LeadLimits } from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';

/*
 * What every "bring leads in from another product" run shares (ADR 0055 inbound, ADR 0056):
 * how one page of people becomes leads, and how a run is shown and closed. The service of each
 * product reads its own pages and hands them here, so the rules cannot differ between them: a
 * lead made here carries `consent_source: none`, a person already in the funnel is left as
 * they are, and only an empty name or email is ever filled.
 */

export type Db = Parameters<Parameters<typeof withWorkspace>[1]>[0];
export type ImportRow = Prisma.IntegrationImportGetPayload<true>;

/** A page is up to fifty people, each a handful of writes: longer than the 5 s default allows on a busy database. */
export const PAGE_TX = { timeout: 20_000, maxWait: 10_000 };

/** Thrown inside a page's transaction to end the run as failed; nothing of the page is kept. */
export class ImportEnded extends Error {
  constructor(readonly failure: HubSpotImportFailure) {
    super(`import ended: ${failure}`);
  }
}

/** The product a run reads from, and the caps of one run. */
export interface ImportSource {
  /** `integration_imports.provider`, and the provider of the links it stores. */
  provider: string;
  /** `leads.source` of a lead it makes. */
  source: string;
  /** Named on the timeline rows it writes. */
  via: string;
  maxRead: number;
  maxLeads: number;
}

export interface ImportPerson {
  phone: { e164: string; type: string } | 'none' | 'invalid';
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}

export interface ImportPage {
  /** In the list's order. A null person is a record that was gone when it was read. */
  entries: { externalId: string; person: ImportPerson | null }[];
  next: string | null;
  /** The list has more and the other product gave no way to ask for it. */
  capped?: boolean;
}

export const clip = (value: string | null | undefined): string | null => (value?.trim() ? value.trim().slice(0, 120) : null);
/** An address as we keep one, or null for anything that is not one. */
export function importEmail(value: string | null | undefined): string | null {
  const email = value?.trim().toLowerCase() ?? '';
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/**
 * One page: the leads, the links, the counts and the run's new place, together. True when
 * the run is over (the list ended, a cap was reached, or another run took its place).
 */
export async function commitImportPage(db: Db, row: ImportRow, page: ImportPage, limits: LeadLimits, src: ImportSource): Promise<boolean> {
  const ids = page.entries.map((e) => e.externalId);
  const workspaceId = row.tenantId;
  // The lock every new lead takes: the plan's count cannot be passed by a lead made beside this page.
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'leads:' + workspaceId}))`;
  const current = await db.integrationImport.findFirst({ where: { id: row.id, tenantId: workspaceId }, select: { status: true, cursor: true } });
  if (!current || current.status !== 'running' || current.cursor !== row.cursor) return true;

  const funnel = row.funnelId ? await db.funnel.findFirst({ where: { id: row.funnelId, tenantId: workspaceId, status: 'active' }, select: { id: true, entryStageId: true } }) : null;
  if (!funnel) throw new ImportEnded('funnel_gone');
  const stages = await db.stage.findMany({ where: { funnelId: funnel.id, deletedAt: null, type: 'open' }, orderBy: { position: 'asc' }, select: { id: true } });
  const stage = stages.find((s) => s.id === funnel.entryStageId) ?? stages[0];
  if (!stage) throw new ImportEnded('funnel_gone');
  let room = limits.max_leads - (await db.lead.count({ where: { tenantId: workspaceId, deletedAt: null } }));

  // The records of this page that already are a lead of the funnel, by the link stored when they came in or were sent.
  const links = ids.length ? await db.integrationLink.findMany({ where: { tenantId: workspaceId, provider: src.provider, externalId: { in: ids } }, select: { leadId: true, externalId: true } }) : [];
  const linkedHere = links.length ? await db.lead.findMany({ where: { id: { in: links.map((l) => l.leadId) }, tenantId: workspaceId, funnelId: funnel.id, deletedAt: null }, select: { id: true, contactId: true } }) : [];
  const here = new Map(linkedHere.map((l) => [l.id, l]));
  // A record of the other product → its lead in this funnel (the newest link wins when a contact has two).
  const known = new Map<string, { id: string; contactId: string }>();
  for (const link of links) {
    const lead = here.get(link.leadId);
    if (lead) known.set(link.externalId, lead);
  }
  const actor = row.startedBy ? { actorType: 'user', actorUserId: row.startedBy } : { actorType: 'system', actorUserId: null };
  // An existing lead had an empty detail filled: said on its timeline by field name, never by value.
  const filledOn = async (leadId: string, fields: string[]): Promise<void> => {
    if (!fields.length) return;
    await db.leadActivity.create({ data: { tenantId: workspaceId, leadId, type: 'field_update', payloadJson: { via: src.via, import_id: row.id, filled: fields }, ...actor } });
    counts.updated += 1;
  };

  const counts = { read: 0, created: 0, existing: 0, updated: 0, noPhone: 0, invalidPhone: 0, gone: 0 };
  const made: string[] = [];
  let stopped: HubSpotImportStop | null = null;
  const now = new Date();

  for (const { externalId, person } of page.entries) {
    if (row.readCount + counts.read >= src.maxRead) {
      stopped = 'max_read';
      break;
    }
    if (!person) {
      counts.read += 1;
      counts.gone += 1;
      continue;
    }
    const linked = known.get(externalId);
    if (linked) {
      // Only what is empty is filled. The phone, the stage, the owner, the tags and the consent are never read from the other product here.
      await filledOn(linked.id, await fillEmpty(db, linked.contactId, person));
      counts.read += 1;
      counts.existing += 1;
      continue;
    }
    if (person.phone === 'none' || person.phone === 'invalid') {
      counts.read += 1;
      if (person.phone === 'none') counts.noPhone += 1;
      else counts.invalidPhone += 1;
      continue;
    }
    const { contact: held, filled } = await contactFor(db, workspaceId, person.phone, person);
    const theirs = await db.lead.findFirst({ where: { tenantId: workspaceId, contactId: held.id, funnelId: funnel.id, deletedAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true } });
    if (theirs) {
      // Known by the phone number: later sends for that lead go to this contact.
      await db.integrationLink.createMany({ data: [{ tenantId: workspaceId, provider: src.provider, leadId: theirs.id, externalId }], skipDuplicates: true });
      await filledOn(theirs.id, filled);
      counts.read += 1;
      counts.existing += 1;
      continue;
    }
    // Neither cap counts the person it stopped at: another run starts with them.
    if (room <= 0) {
      stopped = 'plan_limit';
      break;
    }
    if (row.createdCount + counts.created >= src.maxLeads) {
      stopped = 'max_leads';
      break;
    }
    const lead = await db.lead.create({
      data: { tenantId: workspaceId, contactId: held.id, funnelId: funnel.id, stageId: stage.id, source: src.source, consentSource: 'none', enteredStageAt: now },
      select: { id: true },
    });
    await db.stageHistory.create({ data: { tenantId: workspaceId, leadId: lead.id, funnelId: funnel.id, toStageId: stage.id, decision: 'entry', ...actor } });
    await db.leadActivity.create({
      data: { tenantId: workspaceId, leadId: lead.id, type: 'stage', payloadJson: { decision: 'entry', via: src.via, to_stage_id: stage.id, import_id: row.id }, ...actor },
    });
    await db.integrationLink.create({ data: { tenantId: workspaceId, provider: src.provider, leadId: lead.id, externalId } });
    made.push(lead.id);
    room -= 1;
    counts.read += 1;
    counts.created += 1;
  }

  // The "new lead" send the outbox trigger queued for each of them is spread like a backfill, so a large list is not written back in one burst.
  for (let i = 0; i < made.length; i += BACKFILL_PER_MINUTE) {
    const minutes = Math.floor((row.createdCount + i) / BACKFILL_PER_MINUTE);
    if (minutes === 0) continue;
    await db.integrationDelivery.updateMany({
      // Every app's row, not only the importing one's: a second connected app would otherwise get the whole list at once.
      where: { tenantId: workspaceId, status: 'pending', attempts: 0, leadId: { in: made.slice(i, i + BACKFILL_PER_MINUTE) } },
      data: { nextAttemptAt: new Date(now.getTime() + minutes * 60_000) },
    });
  }

  // More in the list than the other product lets us ask for: the run ends as it does at our own read cap.
  if (stopped === null && page.next === null && page.capped) stopped = 'max_read';
  const finished = stopped !== null || page.next === null;
  await db.integrationImport.update({
    where: { id: row.id },
    data: {
      cursor: page.next,
      readCount: { increment: counts.read },
      createdCount: { increment: counts.created },
      existingCount: { increment: counts.existing },
      updatedCount: { increment: counts.updated },
      noPhoneCount: { increment: counts.noPhone },
      invalidPhoneCount: { increment: counts.invalidPhone },
      goneCount: { increment: counts.gone },
      ...(finished ? { status: 'done', stopped, finishedAt: now } : {}),
    },
  });
  if (finished) {
    await db.auditLog.create({
      data: {
        tenantId: workspaceId,
        actorUserId: null,
        action: 'integration.import_finished',
        targetType: 'integration_import',
        targetId: row.id,
        ip: null,
        metaJson: { provider: src.provider, list: row.externalListId, read: row.readCount + counts.read, created: row.createdCount + counts.created, updated: row.updatedCount + counts.updated, stopped },
      },
    });
  }
  return finished;
}

/** Closes a run that is still going as failed. What it brought in stays. */
export async function endImport(workspaceId: string, importId: string, failure: HubSpotImportFailure, provider: string): Promise<void> {
  await withWorkspace(workspaceId, async (db) => {
    const { count } = await db.integrationImport.updateMany({ where: { id: importId, tenantId: workspaceId, status: 'running' }, data: { status: 'failed', failure, finishedAt: new Date() } });
    if (count === 0) return;
    await db.auditLog.create({
      data: { tenantId: workspaceId, actorUserId: null, action: 'integration.import_failed', targetType: 'integration_import', targetId: importId, ip: null, metaJson: { provider, failure } },
    });
  });
}

export function planLimit(limits: LeadLimits): AppError {
  return new AppError('PLAN_LIMIT', `Your plan stores ${limits.max_leads.toLocaleString('en-US')} leads and all of them are in use. Delete leads you no longer need, or move to a larger plan.`);
}

export function invalid(field: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', message, [{ field, message }]);
}

export async function runView(db: Db, row: ImportRow): Promise<HubSpotImportRun> {
  const funnel = row.funnelId ? await db.funnel.findFirst({ where: { id: row.funnelId, tenantId: row.tenantId }, select: { id: true, name: true } }) : null;
  return {
    id: row.id,
    status: row.status as HubSpotImportRun['status'],
    list: { id: row.externalListId, name: row.externalListName, size: row.externalListSize },
    funnel,
    counts: { read: row.readCount, created: row.createdCount, existing: row.existingCount, updated: row.updatedCount, no_phone: row.noPhoneCount, invalid_phone: row.invalidPhoneCount, gone: row.goneCount },
    stopped: (row.stopped as HubSpotImportStop | null) ?? null,
    failure: (row.failure as HubSpotImportFailure | null) ?? null,
    started_at: row.createdAt.toISOString(),
    finished_at: row.finishedAt?.toISOString() ?? null,
  };
}

const FILLABLE = ['firstName', 'lastName', 'email'] as const;

/**
 * The person behind a phone, as `LeadsService` finds or makes them. `filled` names the details
 * of a person who was already here that were empty and are not any more; a new person has none.
 */
async function contactFor(db: Db, workspaceId: string, phone: { e164: string; type: string }, person: ImportPerson) {
  const details = { firstName: person.firstName, lastName: person.lastName, email: person.email };
  const { count } = await db.contact.createMany({ data: [{ tenantId: workspaceId, phoneE164: phone.e164, phoneType: phone.type, ...details }], skipDuplicates: true });
  const contact = await db.contact.findUniqueOrThrow({ where: { tenantId_phoneE164: { tenantId: workspaceId, phoneE164: phone.e164 } } });
  if (count > 0) return { contact, filled: [] as string[] };
  if (!contact.phoneType) await db.contact.update({ where: { id: contact.id }, data: { phoneType: phone.type } });
  return { contact, filled: await fillEmpty(db, contact.id, person) };
}

/**
 * Fills a person's empty name and email from the HubSpot contact and answers which ones.
 * A detail that holds anything is left as it is: what was typed or changed in Oraly wins, always.
 * The write names the empty value again, so a detail typed between the read and the write stays.
 */
async function fillEmpty(db: Db, contactId: string, person: ImportPerson): Promise<string[]> {
  const contact = await db.contact.findUnique({ where: { id: contactId }, select: { firstName: true, lastName: true, email: true } });
  if (!contact) return [];
  const filled: string[] = [];
  for (const key of FILLABLE) {
    const value = person[key];
    if (!value || contact[key]?.trim()) continue;
    const { count } = await db.contact.updateMany({ where: { id: contactId, OR: [{ [key]: null }, { [key]: '' }] }, data: { [key]: value } });
    if (count > 0) filled.push(FILLED_NAME[key]);
  }
  return filled;
}

const FILLED_NAME = { firstName: 'first_name', lastName: 'last_name', email: 'email' } as const;

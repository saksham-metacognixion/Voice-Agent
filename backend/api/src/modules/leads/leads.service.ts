import { Injectable, Logger } from '@nestjs/common';
import { Prisma, isUniqueViolation, withWorkspace } from '@portal/db';
import {
  type DeletedResponse,
  type CreateLeadRequest,
  type LeadDetail,
  type ConsentSuggestion,
  type LeadConsent,
  type LeadField,
  type LeadHandoffRequest,
  type LeadLimits,
  type LeadLink,
  type LeadTimelineItem,
  type LeadsBoardQuery,
  type LeadsBoardResponse,
  type LeadsBulkRequest,
  type LeadsBulkResponse,
  type LeadsExportRequest,
  type LeadsPage,
  type LeadsQuery,
  type MoveLeadStageRequest,
  type RecordLeadConsentRequest,
  type StageMoveProblem,
  type UpdateLeadRequest,
  LEADS_EXPORT_MAX_ROWS,
  LEAD_TAGS_MAX,
  LEAD_TIMELINE_MAX,
  grantedConsentSource,
  isTimeZone,
  splitFullName,
  stageMove,
  toLeadPhone,
  uuid,
} from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import { maskNumber } from '../../common/mask';
import { cursorArgs, toPage } from '../../common/pagination';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';
import { EventsService } from '../events';
import { FunnelsService, STORED_LEAD } from './funnels.service';
import { createHandedOffLead } from './lead-handoff';
import { LeadRulesService } from './lead-rules.service';
import { assertLeadsEnabled } from './leads-flag';
import { CONSENT_SUGGESTIONS_FLAG } from './postcall.rules';
import {
  LEAD_INCLUDE,
  LIVE_STATUSES,
  type LeadCsvNames,
  type LeadRow,
  leadCsvHeader,
  leadCsvRow,
  leadOrder,
  leadWhere,
  readFields,
  toLink,
  toSummary,
  toTimelineItem,
} from './lead-view';

type Db = Prisma.TransactionClient;
type StageRow = Prisma.StageGetPayload<object>;

const json = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;
const EXPORT_BATCH = 500;

const MOVE_PROBLEMS: Record<StageMoveProblem, { field: string; message: string }> = {
  other_funnel: { field: 'to_stage_id', message: 'That stage is in another funnel. Hand the lead off instead.' },
  stage_deleted: { field: 'to_stage_id', message: 'That stage was removed from the funnel.' },
  reason_required: { field: 'reason', message: 'Say why the lead is moving back.' },
  lost_reason_required: { field: 'lost_reason', message: 'Choose why the lead was lost.' },
};

const leadExists = (field: string) => new AppError('LEAD_EXISTS', 'This person already has an open lead in that funnel.', [{ field, message: 'This person already has an open lead in that funnel.' }]);

/** One change the post-commit step announces on `lead:{id}`. */
interface Change {
  leadId: string;
  type: 'created' | 'updated' | 'stage_changed' | 'deleted' | 'merged';
}

/**
 * Leads (CRM §13 "Leads", C1 and C2; ADR 0053). Any member reads, a viewer with the phone
 * masked; editors and up write, owners and admins delete. Every change to a lead writes a
 * `lead_activities` row (its timeline), a stage change a `stage_history` row too; deletes,
 * do-not-call, hand-offs, merges, bulk actions and exports write `audit_log`. Nothing here
 * dials: there is no call-now until the dialer exists.
 */
@Injectable()
export class LeadsService {
  private readonly log = new Logger(LeadsService.name);

  constructor(
    private readonly config: PlatformConfigService,
    private readonly funnels: FunnelsService,
    private readonly events: EventsService,
    private readonly rules: LeadRulesService,
  ) {}

  // ------------------------------------------------------------------ reads

  async list(ctx: WorkspaceContext, query: LeadsQuery): Promise<LeadsPage> {
    await assertLeadsEnabled(this.config, ctx);
    return withWorkspace(ctx, async (db) => {
      const where = leadWhere(ctx, query);
      const [rows, total] = await Promise.all([
        db.lead.findMany({ where, include: LEAD_INCLUDE, orderBy: leadOrder(query.sort, query.order), ...cursorArgs(query, { uuid: true }) }),
        db.lead.count({ where }),
      ]);
      const page = toPage(rows, query);
      const dnc = await this.dncPhones(db, ctx, page.items);
      return { items: page.items.map((r) => toSummary(r, ctx.role, dnc)), next_cursor: page.next_cursor, total };
    });
  }

  /** C1 board: one column per live stage of the funnel, each with its count and first cards. */
  async board(ctx: WorkspaceContext, query: LeadsBoardQuery): Promise<LeadsBoardResponse> {
    await assertLeadsEnabled(this.config, ctx);
    if (!query.funnel_id) await this.funnels.ensureDefault(ctx);
    return withWorkspace(ctx, async (db) => {
      const funnel = query.funnel_id
        ? await db.funnel.findFirst({ where: { id: query.funnel_id, tenantId: ctx.workspaceId } })
        : await db.funnel.findFirst({ where: { tenantId: ctx.workspaceId, isDefault: true } });
      if (!funnel) throw AppError.notFound('Funnel');
      const stages = await db.stage.findMany({ where: { funnelId: funnel.id, deletedAt: null }, orderBy: { position: 'asc' } });
      const where = leadWhere(ctx, { ...query, funnel_id: funnel.id });
      const counts = new Map(
        (await db.lead.groupBy({ by: ['stageId'], where, _count: { _all: true } })).map((g) => [g.stageId, g._count._all]),
      );
      const pageQuery = { limit: query.per_stage };
      const columns = await Promise.all(
        stages.map(async (stage) => {
          const rows = await db.lead.findMany({ where: { AND: [where, { stageId: stage.id }] }, include: LEAD_INCLUDE, orderBy: leadOrder(query.sort, query.order), take: query.per_stage + 1 });
          return { stage, page: toPage(rows, pageQuery) };
        }),
      );
      const dnc = await this.dncPhones(db, ctx, columns.flatMap((c) => c.page.items));
      return {
        funnel_id: funnel.id,
        total: [...counts.values()].reduce((a, b) => a + b, 0),
        columns: columns.map(({ stage, page }) => ({
          stage_id: stage.id,
          count: counts.get(stage.id) ?? 0,
          leads: page.items.map((r) => toSummary(r, ctx.role, dnc)),
          next_cursor: page.next_cursor,
        })),
      };
    });
  }

  async get(ctx: WorkspaceContext, id: string): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    const suggestions = await this.suggestionsOn(ctx);
    return withWorkspace(ctx, (db) => this.detail(db, ctx, id, suggestions));
  }

  /** C1 "Export CSV", streamed in batches; each batch its own short transaction (ADR 0006). */
  private async *csvRows(ctx: WorkspaceContext, body: LeadsExportRequest): AsyncGenerator<string> {
    yield leadCsvHeader();
    const base = leadWhere(ctx, body);
    const where: Prisma.LeadWhereInput = body.ids?.length ? { AND: [base, { id: { in: [...new Set(body.ids)] } }] } : base;
    const names = await withWorkspace(ctx, (db) => this.csvNames(db, ctx));
    let cursor: string | undefined;
    let written = 0;
    while (written < LEADS_EXPORT_MAX_ROWS) {
      const take = Math.min(EXPORT_BATCH, LEADS_EXPORT_MAX_ROWS - written);
      const batch = await withWorkspace(ctx, async (db) => {
        const rows = await db.lead.findMany({
          where,
          include: LEAD_INCLUDE,
          orderBy: leadOrder(body.sort, body.order),
          take,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        return { rows, dnc: await this.dncPhones(db, ctx, rows) };
      });
      for (const row of batch.rows) yield leadCsvRow(toSummary(row, ctx.role, batch.dnc), names);
      written += batch.rows.length;
      if (batch.rows.length < take) break;
      cursor = batch.rows[batch.rows.length - 1]!.id;
    }
  }

  /** The export's audit row, written once the request is accepted (the file is the customer's own data). */
  /** The one way to an export: the flag, then the audit row, then the rows. Nothing streams unaudited. */
  async exportCsv(ctx: WorkspaceContext, body: LeadsExportRequest): Promise<AsyncGenerator<string>> {
    await assertLeadsEnabled(this.config, ctx);
    const { ids, ...filters } = body;
    await withWorkspace(ctx, (db) => this.audit(db, ctx, 'lead.exported', null, { filters, ids: ids?.length ?? null }));
    return this.csvRows(ctx, body);
  }

  // ------------------------------------------------------------------ writes

  /** C1 "+ Lead". The person is found or created by phone; their open lead in the funnel must not exist yet. */
  async create(ctx: WorkspaceContext, input: CreateLeadRequest): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    if (!input.funnel_id) await this.funnels.ensureDefault(ctx);
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    const id = await this.unique('phone', () =>
      withWorkspace(ctx, async (db) => {
        await this.assertRoom(db, ctx, limits);
        const tenant = await db.tenant.findUniqueOrThrow({ where: { id: ctx.workspaceId }, select: { country: true } });
        const phone = toLeadPhone(input.phone, tenant.country);
        if (!phone) throw invalid('phone', 'That is not a phone number we recognise.');
        if (input.timezone && !isTimeZone(input.timezone)) throw invalid('timezone', 'Not a time zone we recognise.');
        if (input.owner_user_id) await this.assertMember(db, ctx, input.owner_user_id, 'owner_user_id');

        const funnel = input.funnel_id
          ? await db.funnel.findFirst({ where: { id: input.funnel_id, tenantId: ctx.workspaceId } })
          : await db.funnel.findFirst({ where: { tenantId: ctx.workspaceId, isDefault: true } });
        if (!funnel) throw AppError.notFound('Funnel');
        if (funnel.status !== 'active') throw new AppError('CONFLICT', 'This funnel is archived and takes no new leads.');
        const stage = await this.entryStage(db, funnel, input.stage_id, 'stage_id');

        const names = input.first_name || input.last_name || !input.full_name ? { first_name: input.first_name ?? null, last_name: input.last_name ?? null } : splitFullName(input.full_name);
        const contact = await this.contactFor(db, ctx, phone, {
          firstName: names.first_name,
          lastName: names.last_name,
          email: input.email ?? null,
          company: input.company ?? null,
          timezone: input.timezone ?? null,
          language: input.language ?? null,
        });
        // A person who had a lead here before comes back as a new one, linked ("Prev: Lost", CRM §5.5 re-entry).
        const previous = await db.lead.findFirst({
          where: { contactId: contact.id, funnelId: funnel.id, deletedAt: null, status: { in: ['won', 'lost'] } },
          orderBy: { updatedAt: 'desc' },
          select: { id: true },
        });
        const now = new Date();
        const fields: Record<string, LeadField> = {};
        for (const [k, v] of Object.entries(input.fields ?? {})) if (v !== null) fields[k] = manualField(v, now);
        if (input.notes) fields.notes = manualField(input.notes, now);

        const lead = await db.lead.create({
          data: {
            tenantId: ctx.workspaceId,
            contactId: contact.id,
            funnelId: funnel.id,
            stageId: stage.id,
            ownerUserId: input.owner_user_id ?? null,
            source: input.source ?? null,
            consentSource: input.consent_source,
            consentAt: input.consent_at ? new Date(input.consent_at) : null,
            tags: dedupe(input.tags ?? []),
            fieldsJson: json(fields),
            previousLeadId: previous?.id ?? null,
            enteredStageAt: now,
          },
        });
        if (input.consent_source !== 'none') {
          await db.consentRecord.create({
            data: {
              tenantId: ctx.workspaceId,
              contactId: contact.id,
              leadId: lead.id,
              source: input.consent_source,
              capturedAt: input.consent_at ? new Date(input.consent_at) : null,
              evidenceText: input.consent_evidence ?? null,
              attestedByUserId: ctx.userId,
            },
          });
        }
        await db.stageHistory.create({ data: { tenantId: ctx.workspaceId, leadId: lead.id, funnelId: funnel.id, toStageId: stage.id, decision: 'entry', actorType: 'user', actorUserId: ctx.userId } });
        await this.activity(db, ctx, lead.id, 'stage', { decision: 'entry', via: 'manual', to_stage_id: stage.id, previous_lead_id: previous?.id ?? null });
        return lead.id;
      }),
    );
    this.announce(ctx, [{ leadId: id, type: 'created' }]);
    return this.get(ctx, id);
  }

  async update(ctx: WorkspaceContext, id: string, input: UpdateLeadRequest): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    await withWorkspace(ctx, async (db) => {
      const lead = await this.load(db, ctx, id);
      const contactData: Prisma.ContactUpdateInput = {};
      if (input.first_name !== undefined) contactData.firstName = input.first_name;
      if (input.last_name !== undefined) contactData.lastName = input.last_name;
      if (input.email !== undefined) contactData.email = input.email;
      if (input.company !== undefined) contactData.company = input.company;
      if (input.language !== undefined) contactData.language = input.language;
      if (input.timezone !== undefined) {
        if (input.timezone !== null && !isTimeZone(input.timezone)) throw invalid('timezone', 'Not a time zone we recognise.');
        contactData.timezone = input.timezone;
      }
      if (Object.keys(contactData).length) await db.contact.update({ where: { id: lead.contactId }, data: contactData });

      const data: Prisma.LeadUpdateInput = {};
      if (input.owner_user_id !== undefined) {
        if (input.owner_user_id) await this.assertMember(db, ctx, input.owner_user_id, 'owner_user_id');
        data.ownerUserId = input.owner_user_id;
      }
      if (input.source !== undefined) data.source = input.source;
      if (input.tags !== undefined) data.tags = dedupe(input.tags);
      if (input.interest_level !== undefined) data.interestLevel = input.interest_level;
      if (input.value !== undefined) data.value = input.value;
      if (input.dial_paused !== undefined) {
        data.dialPaused = input.dial_paused;
        if (input.dial_paused) await this.cancelQueued(db, lead.id);
      }
      if (input.fields !== undefined) {
        const fields = readFields(lead.fieldsJson);
        const now = new Date();
        for (const [k, v] of Object.entries(input.fields)) {
          if (v === null) delete fields[k];
          else fields[k] = manualField(v, now);
        }
        data.fieldsJson = json(fields);
      }
      if (Object.keys(data).length) await db.lead.update({ where: { id: lead.id }, data });
      await this.activity(db, ctx, lead.id, 'field_update', { changed: Object.keys(input), fields: input.fields ? Object.keys(input.fields) : undefined });
    });
    this.announce(ctx, [{ leadId: id, type: 'updated' }]);
    return this.get(ctx, id);
  }

  /** C1 drag, C2 "Advance" / "Mark lost": logged as `manual`, holds the AI's moves until the next touch. */
  async moveStage(ctx: WorkspaceContext, id: string, input: MoveLeadStageRequest): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    const moved = await this.unique('to_stage_id', () => withWorkspace(ctx, (db) => this.moveIn(db, ctx, id, input)));
    if (moved) {
      this.announce(ctx, [{ leadId: id, type: 'stage_changed' }]);
      // A stage that hands its leads to another funnel does so as the lead arrives (CRM §5.4); a refusal is the daily sweep's to try again.
      await this.rules.handOffOnEntry(id).catch((e: unknown) => this.log.error(`lead ${id} entered a hand-off stage and was not handed off: ${String(e)}`));
    }
    return this.get(ctx, id);
  }

  /** C2 "Add note": a `note` entry on the timeline. */
  async addNote(ctx: WorkspaceContext, id: string, text: string): Promise<LeadTimelineItem> {
    await assertLeadsEnabled(this.config, ctx);
    const item = await withWorkspace(ctx, async (db) => {
      const lead = await this.load(db, ctx, id);
      const row = await this.activity(db, ctx, lead.id, 'note', { text });
      return toTimelineItem(row, await this.memberNames(db, [ctx.userId]));
    });
    this.announce(ctx, [{ leadId: id, type: 'updated' }]);
    return item;
  }

  /** A new lead for the same person in another funnel, linked to this one (CRM §5.5). */
  async handoff(ctx: WorkspaceContext, id: string, input: LeadHandoffRequest): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    const created = await this.unique('funnel_id', () => withWorkspace(ctx, (db) => this.handoffIn(db, ctx, id, input, limits)));
    this.announce(ctx, [
      { leadId: id, type: 'updated' },
      { leadId: created, type: 'created' },
    ]);
    return this.get(ctx, created);
  }

  /** C2 "Mark DNC": the person's phone goes on the workspace's do-not-call list (ADR 0053 §3). */
  async markDnc(ctx: WorkspaceContext, id: string, reason: string | undefined): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    await withWorkspace(ctx, (db) => this.dncIn(db, ctx, id, reason));
    this.announce(ctx, [{ leadId: id, type: 'updated' }]);
    return this.get(ctx, id);
  }

  /**
   * "Record calling consent" on a lead that exists (ADR 0053 §17): who agreed, when, how and the
   * evidence, as a new `consent_records` row; the lead shows the newest. It is this lead's
   * alone, never the person's other leads'. **It places no call and queues none**: nothing
   * dials a lead yet, and the dialer will read consent through `decideOutbound()`.
   */
  async recordConsent(ctx: WorkspaceContext, id: string, input: RecordLeadConsentRequest): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    await withWorkspace(ctx, async (db) => {
      const lead = await this.loadLocked(db, ctx, id);
      const givenAt = new Date(input.given_at);
      if (givenAt.getTime() > Date.now() + CONSENT_CLOCK_SLACK_MS) throw invalid('given_at', 'Consent cannot be dated in the future.');
      // Someone who asked not to be called is taken off the list first, by a person, on purpose.
      if (await db.dncEntry.findUnique({ where: { tenantId_e164: { tenantId: ctx.workspaceId, e164: lead.contact.phoneE164 } }, select: { id: true } })) {
        throw new AppError('DNC_LISTED', 'This person is on your do-not-call list. Remove them from the list before recording consent.');
      }
      const record = await db.consentRecord.create({
        data: {
          tenantId: ctx.workspaceId,
          contactId: lead.contactId,
          leadId: lead.id,
          kind: 'granted',
          source: input.source,
          capturedAt: givenAt,
          evidenceText: input.evidence,
          givenBy: input.given_by,
          attestedByUserId: ctx.userId,
        },
        select: { id: true },
      });
      await db.lead.update({ where: { id: lead.id }, data: { consentSource: input.source, consentAt: givenAt } });
      await this.activity(db, ctx, lead.id, 'consent', { kind: 'granted', source: input.source, given_at: givenAt.toISOString(), consent_record_id: record.id, replaced: lead.consentSource !== 'none' });
      // The evidence and the name stay on the consent record; the audit row says that it happened.
      await this.audit(db, ctx, 'lead.consent_recorded', lead.id, { consent_record_id: record.id, source: input.source, given_at: givenAt.toISOString(), previous_source: lead.consentSource });
    });
    this.announce(ctx, [{ leadId: id, type: 'updated' }]);
    return this.get(ctx, id);
  }

  /**
   * "Remove consent": a `withdrawn` record beside the grants (which stay), the lead back to
   * `none`, and anything queued for it cancelled. A lead with no consent is left as it is.
   */
  async withdrawConsent(ctx: WorkspaceContext, id: string, reason: string | undefined): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    const changed = await withWorkspace(ctx, async (db) => {
      const lead = await this.loadLocked(db, ctx, id);
      if (lead.consentSource === 'none') return false;
      const record = await db.consentRecord.create({
        data: { tenantId: ctx.workspaceId, contactId: lead.contactId, leadId: lead.id, kind: 'withdrawn', source: lead.consentSource, capturedAt: new Date(), evidenceText: reason ?? null, attestedByUserId: ctx.userId },
        select: { id: true },
      });
      await db.lead.update({ where: { id: lead.id }, data: { consentSource: 'none', consentAt: null } });
      await this.cancelQueued(db, lead.id);
      await this.activity(db, ctx, lead.id, 'consent', { kind: 'withdrawn', source: lead.consentSource, consent_record_id: record.id });
      await this.audit(db, ctx, 'lead.consent_withdrawn', lead.id, { consent_record_id: record.id, previous_source: lead.consentSource });
      return true;
    });
    if (changed) this.announce(ctx, [{ leadId: id, type: 'updated' }]);
    return this.get(ctx, id);
  }

  /**
   * Confirm what the after-call read heard (ADR 0053 §18): the member's confirmation is what
   * grants. The words are copied onto the consent record, so they outlive the transcript.
   * Refused when the suggestion is no longer waiting, when the number is on the do-not-call
   * list, or when consent was taken back after that call. Places no call and queues none.
   */
  async confirmConsentSuggestion(ctx: WorkspaceContext, id: string, suggestionId: string): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    await this.assertSuggestionsOn(ctx);
    await withWorkspace(ctx, async (db) => {
      const lead = await this.loadLocked(db, ctx, id);
      const suggestion = await this.pendingSuggestion(db, ctx, lead.id, suggestionId);
      if (await db.dncEntry.findUnique({ where: { tenantId_e164: { tenantId: ctx.workspaceId, e164: lead.contact.phoneE164 } }, select: { id: true } })) {
        throw new AppError('DNC_LISTED', 'This person is on your do-not-call list. Remove them from the list before recording consent.');
      }
      const takenBack = await db.consentRecord.findFirst({ where: { leadId: lead.id, tenantId: ctx.workspaceId, kind: 'withdrawn', createdAt: { gte: suggestion.callAt } }, select: { id: true } });
      if (takenBack) throw settled();

      const person = [lead.contact.firstName, lead.contact.lastName].filter(Boolean).join(' ') || null;
      const words = suggestion.agentQuestion ? `Asked: "${suggestion.agentQuestion}" Answered: "${suggestion.callerWords}"` : `Said: "${suggestion.callerWords}"`;
      const record = await db.consentRecord.create({
        data: { tenantId: ctx.workspaceId, contactId: lead.contactId, leadId: lead.id, kind: 'granted', source: 'call', capturedAt: suggestion.callAt, evidenceText: words, givenBy: person, callId: suggestion.callId, attestedByUserId: ctx.userId },
        select: { id: true },
      });
      const claimed = await db.consentSuggestion.updateMany({ where: { id: suggestion.id, status: 'pending' }, data: { status: 'confirmed', resolvedBy: ctx.userId, resolvedAt: new Date(), consentRecordId: record.id } });
      if (claimed.count !== 1) throw settled();
      await db.lead.update({ where: { id: lead.id }, data: { consentSource: 'call', consentAt: suggestion.callAt } });
      await this.activity(db, ctx, lead.id, 'consent', { kind: 'granted', source: 'call', via: 'suggestion', given_at: suggestion.callAt.toISOString(), consent_record_id: record.id, suggestion_id: suggestion.id, replaced: lead.consentSource !== 'none' });
      await this.audit(db, ctx, 'lead.consent_confirmed', lead.id, { consent_record_id: record.id, suggestion_id: suggestion.id, call_id: suggestion.callId, previous_source: lead.consentSource });
    });
    this.announce(ctx, [{ leadId: id, type: 'updated' }]);
    return this.get(ctx, id);
  }

  /** "Not consent": the suggestion is closed and nothing about the lead's consent changes. */
  async rejectConsentSuggestion(ctx: WorkspaceContext, id: string, suggestionId: string, reason: string | undefined): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    await this.assertSuggestionsOn(ctx);
    await withWorkspace(ctx, async (db) => {
      const lead = await this.load(db, ctx, id);
      const suggestion = await this.pendingSuggestion(db, ctx, lead.id, suggestionId);
      const closed = await db.consentSuggestion.updateMany({ where: { id: suggestion.id, status: 'pending' }, data: { status: 'rejected', rejectReason: reason ?? null, resolvedBy: ctx.userId, resolvedAt: new Date() } });
      if (closed.count !== 1) throw settled();
      await this.activity(db, ctx, lead.id, 'consent', { kind: 'suggestion_rejected', suggestion_id: suggestion.id });
      await this.audit(db, ctx, 'lead.consent_suggestion_rejected', lead.id, { suggestion_id: suggestion.id, call_id: suggestion.callId });
    });
    this.announce(ctx, [{ leadId: id, type: 'updated' }]);
    return this.get(ctx, id);
  }

  /**
   * With the suggestions flag off for the workspace a waiting suggestion is neither shown nor
   * acted on; it is kept, and is back if the flag returns before it expires.
   */
  private async suggestionsOn(ctx: WorkspaceContext): Promise<boolean> {
    return (await this.config.flagsFor(ctx.workspaceId)).flags[CONSENT_SUGGESTIONS_FLAG] === true;
  }

  private async assertSuggestionsOn(ctx: WorkspaceContext): Promise<void> {
    if (!(await this.suggestionsOn(ctx))) throw new AppError('NOT_FOUND', 'That suggestion was not found.');
  }

  /** The lead's suggestion while it can still be acted on: waiting, in date, its words still held. */
  private async pendingSuggestion(db: Db, ctx: WorkspaceContext, leadId: string, suggestionId: string) {
    const row = uuid.safeParse(suggestionId).success ? await db.consentSuggestion.findFirst({ where: { id: suggestionId, leadId, tenantId: ctx.workspaceId } }) : null;
    if (!row) throw new AppError('NOT_FOUND', 'That suggestion was not found.');
    if (row.status !== 'pending' || row.expiresAt.getTime() <= Date.now() || !row.callerWords) throw settled();
    return { ...row, callerWords: row.callerWords };
  }

  /**
   * C2 "Merge with…": the duplicate `fromId` (same funnel) is folded into this lead, which must
   * be open or parked. The survivor keeps its own values and takes the duplicate's where it has
   * none; the duplicate is retired (`merged_into_id`, `deleted_at`) and its timeline shows on
   * the survivor's. Consent is a person's: it moves only between leads of the same contact.
   */
  async merge(ctx: WorkspaceContext, id: string, fromId: string): Promise<LeadDetail> {
    await assertLeadsEnabled(this.config, ctx);
    if (id === fromId) throw invalid('from_lead_id', 'A lead cannot be merged into itself.');
    await withWorkspace(ctx, async (db) => {
      const into = await this.load(db, ctx, id);
      const from = await this.load(db, ctx, fromId, 'from_lead_id');
      if (!(LIVE_STATUSES as readonly string[]).includes(into.status)) throw new AppError('CONFLICT', 'Merge into the lead that is still open.');
      if (from.funnelId !== into.funnelId) throw invalid('from_lead_id', 'Only leads in the same funnel can be merged. Hand one off instead.');

      const fields = { ...readFields(from.fieldsJson), ...readFields(into.fieldsJson) };
      const sameContact = from.contactId === into.contactId;
      const takeConsent = sameContact && into.consentSource === 'none' && from.consentSource !== 'none';
      await db.lead.update({ where: { id: from.id }, data: { mergedIntoId: into.id, deletedAt: new Date() } });
      await db.lead.updateMany({ where: { mergedIntoId: from.id, tenantId: ctx.workspaceId }, data: { mergedIntoId: into.id } });
      await db.lead.update({
        where: { id: into.id },
        data: {
          tags: dedupe([...into.tags, ...from.tags]).slice(0, LEAD_TAGS_MAX),
          fieldsJson: json(fields),
          ownerUserId: into.ownerUserId ?? from.ownerUserId,
          interestLevel: into.interestLevel ?? from.interestLevel,
          value: into.value ?? from.value,
          source: into.source ?? from.source,
          ...(takeConsent ? { consentSource: from.consentSource, consentAt: from.consentAt } : {}),
        },
      });
      await this.cancelQueued(db, from.id);
      await this.activity(db, ctx, into.id, 'merge', { merged_from: from.id, same_contact: sameContact });
      await this.activity(db, ctx, from.id, 'merge', { merged_into: into.id });
      await this.audit(db, ctx, 'lead.merged', into.id, { merged_from: from.id });
    });
    this.announce(ctx, [
      { leadId: id, type: 'updated' },
      { leadId: fromId, type: 'merged' },
    ]);
    return this.get(ctx, id);
  }

  /** Owner/admin. Soft: calls, history and consent records reference a lead for ever. */
  async remove(ctx: WorkspaceContext, id: string): Promise<DeletedResponse> {
    await assertLeadsEnabled(this.config, ctx);
    await withWorkspace(ctx, (db) => this.deleteIn(db, ctx, id));
    this.announce(ctx, [{ leadId: id, type: 'deleted' }]);
    return { deleted: true };
  }

  /**
   * C1 bulk actions. Each lead in its own transaction, judged as its single route judges it:
   * one lead that cannot move (a reason missing, a duplicate in the target funnel) is reported
   * in `skipped` and the others go ahead. Delete is owner/admin, as `DELETE /leads/:id` is.
   */
  async bulk(ctx: WorkspaceContext, input: LeadsBulkRequest): Promise<LeadsBulkResponse> {
    await assertLeadsEnabled(this.config, ctx);
    if (input.action === 'delete' && ctx.role !== 'owner' && ctx.role !== 'admin') throw new AppError('FORBIDDEN_ROLE', 'Only an owner or an admin can delete leads.');
    if (input.action === 'assign_owner' && input.owner_user_id) {
      const owner = input.owner_user_id;
      await withWorkspace(ctx, (db) => this.assertMember(db, ctx, owner, 'owner_user_id'));
    }
    const limits = await this.config.leadLimitsFor(ctx.workspaceId);
    let updated = 0;
    const skipped: LeadsBulkResponse['skipped'] = [];
    const changes: Change[] = [];
    for (const id of [...new Set(input.ids)]) {
      try {
        const change = await this.bulkOne(ctx, id, input, limits);
        if (change.length) {
          updated += 1;
          changes.push(...change);
        }
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        skipped.push({ id, code: error.code, message: error.message });
      }
    }
    await withWorkspace(ctx, (db) => this.audit(db, ctx, `lead.bulk_${input.action}`, null, { requested: input.ids.length, updated, skipped: skipped.length }));
    this.announce(ctx, changes);
    return { updated, skipped };
  }

  private bulkOne(ctx: WorkspaceContext, id: string, input: LeadsBulkRequest, limits: LeadLimits): Promise<Change[]> {
    const one = (type: Change['type']) => [{ leadId: id, type }];
    switch (input.action) {
      case 'move_stage':
        return this.unique('to_stage_id', () =>
          withWorkspace(ctx, async (db) => ((await this.moveIn(db, ctx, id, { to_stage_id: input.to_stage_id, reason: input.reason, lost_reason: input.lost_reason, note: input.note })) ? one('stage_changed') : [])),
        );
      case 'handoff':
        return this.unique('funnel_id', async () => {
          const created = await withWorkspace(ctx, (db) => this.handoffIn(db, ctx, id, { funnel_id: input.funnel_id, stage_id: input.stage_id }, limits));
          return [...one('updated'), { leadId: created, type: 'created' as const }];
        });
      case 'mark_dnc':
        return withWorkspace(ctx, async (db) => ((await this.dncIn(db, ctx, id, input.reason)) ? one('updated') : []));
      case 'delete':
        return withWorkspace(ctx, async (db) => {
          await this.deleteIn(db, ctx, id);
          return one('deleted');
        });
      case 'assign_owner':
      case 'pause_dialing':
      case 'resume_dialing':
      case 'add_tag':
        return withWorkspace(ctx, async (db) => {
          const lead = await this.load(db, ctx, id);
          const data: Prisma.LeadUpdateInput = {};
          if (input.action === 'assign_owner' && lead.ownerUserId !== input.owner_user_id) data.ownerUserId = input.owner_user_id;
          if (input.action === 'pause_dialing' && !lead.dialPaused) data.dialPaused = true;
          if (input.action === 'resume_dialing' && lead.dialPaused) data.dialPaused = false;
          if (input.action === 'add_tag' && !lead.tags.includes(input.tag)) {
            if (lead.tags.length >= LEAD_TAGS_MAX) throw invalid('tag', `A lead has at most ${LEAD_TAGS_MAX} tags.`);
            data.tags = [...lead.tags, input.tag];
          }
          if (!Object.keys(data).length) return [];
          await db.lead.update({ where: { id: lead.id }, data });
          if (input.action === 'pause_dialing') await this.cancelQueued(db, lead.id);
          await this.activity(db, ctx, lead.id, 'field_update', { changed: Object.keys(data).map(snake), via: 'bulk' });
          return one('updated');
        });
    }
  }

  // ------------------------------------------------------------------ one lead, inside a transaction

  /** False when the lead is already at that stage: nothing is written. */
  private async moveIn(db: Db, ctx: WorkspaceContext, id: string, input: MoveLeadStageRequest): Promise<boolean> {
    const lead = await this.load(db, ctx, id);
    if (lead.stageId === input.to_stage_id) return false;
    const [from, to] = await Promise.all([db.stage.findFirst({ where: { id: lead.stageId } }), db.stage.findFirst({ where: { id: input.to_stage_id, tenantId: ctx.workspaceId } })]);
    if (!to) throw AppError.notFound('Stage');
    const funnel = await db.funnel.findFirst({ where: { id: lead.funnelId }, select: { status: true } });
    if (funnel?.status !== 'active') throw new AppError('CONFLICT', 'This funnel is archived. Its leads can no longer be moved.');
    const verdict = stageMove({ status: lead.status, stage: moveStage(from!) }, moveStage(to), { reason: input.reason, lost_reason: input.lost_reason });
    if (!verdict.ok) {
      const p = MOVE_PROBLEMS[verdict.problem];
      throw invalid(p.field, p.message);
    }
    const now = new Date();
    await db.lead.update({
      where: { id: lead.id },
      data: {
        stageId: to.id,
        status: verdict.status,
        lostReason: verdict.status === 'lost' ? input.lost_reason! : null,
        ...(to.type === 'won' && input.value !== undefined ? { value: input.value } : {}),
        enteredStageAt: now,
        touchesInStage: 0,
        stuck: false,
        stuckSince: null,
        stuckBlocker: null,
        stuckActionTaken: null,
        manualHold: true,
        needsReview: false,
      },
    });
    // A person has placed the lead: a suggestion still waiting for review is answered by that.
    await db.reviewItem.updateMany({ where: { leadId: lead.id, status: 'open' }, data: { status: 'overridden', resolvedBy: ctx.userId, resolvedAt: now, overrideToStageId: to.id } });
    if (!(LIVE_STATUSES as readonly string[]).includes(verdict.status)) await this.cancelQueued(db, lead.id);
    await db.stageHistory.create({
      data: {
        tenantId: ctx.workspaceId,
        leadId: lead.id,
        funnelId: lead.funnelId,
        fromStageId: lead.stageId,
        toStageId: to.id,
        decision: 'manual',
        reason: input.reason ?? input.note ?? null,
        lostReason: verdict.status === 'lost' ? input.lost_reason! : null,
        actorType: 'user',
        actorUserId: ctx.userId,
      },
    });
    await this.activity(db, ctx, lead.id, 'stage', {
      decision: 'manual',
      from_stage_id: lead.stageId,
      to_stage_id: to.id,
      backward: verdict.backward,
      reason: input.reason ?? null,
      note: input.note ?? null,
      lost_reason: verdict.status === 'lost' ? input.lost_reason : null,
    });
    return true;
  }

  /** The new lead's id. */
  private async handoffIn(db: Db, ctx: WorkspaceContext, id: string, input: LeadHandoffRequest, limits: LeadLimits): Promise<string> {
    await this.assertRoom(db, ctx, limits);
    const lead = await this.load(db, ctx, id);
    if (input.funnel_id === lead.funnelId) throw invalid('funnel_id', 'Hand off to another funnel. Move the lead to a stage of this one instead.');
    const funnel = await db.funnel.findFirst({ where: { id: input.funnel_id, tenantId: ctx.workspaceId } });
    if (!funnel) throw AppError.notFound('Funnel');
    if (funnel.status !== 'active') throw new AppError('CONFLICT', 'That funnel is archived and takes no new leads.');
    const stage = await this.entryStage(db, funnel, input.stage_id, 'stage_id');
    // A do-not-call person is never handed off: consent carries over, a refusal must too (CRM §5.5).
    if (await db.dncEntry.findUnique({ where: { tenantId_e164: { tenantId: ctx.workspaceId, e164: lead.contact.phoneE164 } }, select: { id: true } })) {
      throw new AppError('DNC_LISTED', 'This person is on your do-not-call list and cannot be handed off.');
    }
    const live = await db.lead.findFirst({ where: { contactId: lead.contactId, funnelId: funnel.id, deletedAt: null, status: { in: [...LIVE_STATUSES] } }, select: { id: true } });
    if (live) throw leadExists('funnel_id');

    const created = { id: await createHandedOffLead(db, { lead, funnelId: funnel.id, stageId: stage.id, actor: { type: 'user', userId: ctx.userId }, note: input.note }) };
    await this.audit(db, ctx, 'lead.handed_off', lead.id, { to_lead_id: created.id, to_funnel_id: funnel.id });
    return created.id;
  }

  /**
   * "Leads stored" (CRM §11): a new lead is refused once the plan's count is reached. Under a
   * per-workspace lock, so two creates at once cannot both take the last place.
   */
  private async assertRoom(db: Db, ctx: WorkspaceContext, limits: LeadLimits): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'leads:' + ctx.workspaceId}))`;
    const stored = await db.lead.count({ where: { tenantId: ctx.workspaceId, ...STORED_LEAD } });
    if (stored < limits.max_leads) return;
    throw new AppError('PLAN_LIMIT', `Your plan stores ${limits.max_leads.toLocaleString('en-US')} leads and all of them are in use. Delete leads you no longer need, or move to a larger plan.`);
  }

  /** False when the phone was already on the list: no second entry, no second audit row. */
  private async dncIn(db: Db, ctx: WorkspaceContext, id: string, reason: string | undefined): Promise<boolean> {
    const lead = await this.load(db, ctx, id);
    const e164 = lead.contact.phoneE164;
    const existing = await db.dncEntry.findUnique({ where: { tenantId_e164: { tenantId: ctx.workspaceId, e164 } }, select: { id: true } });
    if (existing) return false;
    const entry = await db.dncEntry.create({ data: { tenantId: ctx.workspaceId, e164, source: 'lead', reason: reason ?? null, createdBy: ctx.userId } });
    await this.cancelQueuedForContact(db, ctx, lead.contactId);
    await this.activity(db, ctx, lead.id, 'dnc', { reason: reason ?? null });
    await db.auditLog.create({
      data: {
        tenantId: ctx.workspaceId,
        actorUserId: ctx.userId,
        action: 'dnc.added',
        targetType: 'dnc_entry',
        targetId: entry.id,
        ip: ctx.ip ?? null,
        metaJson: json({ number: maskNumber(e164), source: 'lead', lead_id: lead.id, request_id: ctx.requestId ?? null }),
      },
    });
    return true;
  }

  private async deleteIn(db: Db, ctx: WorkspaceContext, id: string): Promise<void> {
    const lead = await this.load(db, ctx, id);
    await db.lead.update({ where: { id: lead.id }, data: { deletedAt: new Date() } });
    await this.cancelQueued(db, lead.id);
    await this.audit(db, ctx, 'lead.deleted', lead.id, { funnel_id: lead.funnelId, status: lead.status });
  }

  // ------------------------------------------------------------------ helpers

  private async detail(db: Db, ctx: WorkspaceContext, id: string, suggestions: boolean): Promise<LeadDetail> {
    const lead = await this.load(db, ctx, id);
    const merged = await db.lead.findMany({ where: { mergedIntoId: lead.id, tenantId: ctx.workspaceId }, select: { id: true } });
    const [activities, next, previous, dnc, newest, suggestion] = await Promise.all([
      db.leadActivity.findMany({ where: { leadId: { in: [lead.id, ...merged.map((m) => m.id)] }, tenantId: ctx.workspaceId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: LEAD_TIMELINE_MAX }),
      db.lead.findMany({ where: { previousLeadId: lead.id, tenantId: ctx.workspaceId, deletedAt: null }, orderBy: { createdAt: 'asc' } }),
      lead.previousLeadId ? db.lead.findFirst({ where: { id: lead.previousLeadId, tenantId: ctx.workspaceId, deletedAt: null } }) : null,
      this.dncPhones(db, ctx, [lead]),
      lead.consentSource === 'none' ? null : db.consentRecord.findFirst({ where: { leadId: lead.id, tenantId: ctx.workspaceId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      !suggestions ? null : db.consentSuggestion.findFirst({ where: { leadId: lead.id, tenantId: ctx.workspaceId, status: 'pending', expiresAt: { gt: new Date() }, callerWords: { not: null } } }),
    ]);
    // A grant that was taken back since is not this consent's evidence (consent can arrive by a merge).
    const grant = newest?.kind === 'granted' ? newest : null;
    const names = await this.memberNames(db, [...activities.map((a) => a.actorUserId), grant?.attestedByUserId ?? null].filter((u): u is string => u !== null));
    const links: LeadLink[] = [...(previous ? [toLink(previous, 'previous')] : []), ...next.map((n) => toLink(n, 'next'))];
    return { ...toSummary(lead, ctx.role, dnc), consent: consentOf(lead, grant, names), consent_suggestion: suggestion ? toSuggestion(suggestion, ctx.role) : null, fields: readFields(lead.fieldsJson), links, timeline: activities.map((a) => toTimelineItem(a, names)) };
  }

  /**
   * The lead as it stands once its row is ours until the transaction ends. Every consent write
   * starts here, and so does the do-not-call trigger, so a grant and a listing of the same
   * number happen one after the other and the second one sees the first.
   */
  private async loadLocked(db: Db, ctx: WorkspaceContext, id: string): Promise<LeadRow> {
    if (uuid.safeParse(id).success) await db.$queryRaw`SELECT 1 FROM "leads" WHERE "id" = ${id}::uuid AND "tenant_id" = ${ctx.workspaceId}::uuid FOR UPDATE`;
    return this.load(db, ctx, id);
  }

  private async load(db: Db, ctx: WorkspaceContext, id: string, field?: string): Promise<LeadRow> {
    const row = uuid.safeParse(id).success ? await db.lead.findFirst({ where: { id, tenantId: ctx.workspaceId, deletedAt: null }, include: LEAD_INCLUDE }) : null;
    if (!row) {
      if (field) throw invalid(field, 'That lead was not found.');
      throw AppError.notFound('Lead');
    }
    return row;
  }

  /** The stage a lead enters a funnel at: the one asked for (an open stage of it), else the funnel's entry stage. */
  private async entryStage(db: Db, funnel: { id: string; entryStageId: string | null }, stageId: string | undefined, field: string): Promise<StageRow> {
    const stages = await db.stage.findMany({ where: { funnelId: funnel.id, deletedAt: null }, orderBy: { position: 'asc' } });
    const open = stages.filter((s) => s.type === 'open');
    if (stageId) {
      const chosen = open.find((s) => s.id === stageId);
      if (!chosen) throw invalid(field, 'Choose an open stage of that funnel.');
      return chosen;
    }
    const entry = open.find((s) => s.id === funnel.entryStageId) ?? open[0];
    if (!entry) throw new AppError('CONFLICT', 'That funnel has no open stage to start at.');
    return entry;
  }

  /**
   * The person behind a phone. `ON CONFLICT DO NOTHING` first, so two leads created for one
   * phone at once never race on `contacts (tenant_id, phone_e164)`; then the empty details of
   * an existing person are filled, never overwritten.
   */
  private async contactFor(
    db: Db,
    ctx: WorkspaceContext,
    phone: { e164: string; type: string },
    details: { firstName: string | null; lastName: string | null; email: string | null; company: string | null; timezone: string | null; language: string | null },
  ) {
    await db.contact.createMany({ data: [{ tenantId: ctx.workspaceId, phoneE164: phone.e164, phoneType: phone.type, ...details }], skipDuplicates: true });
    const contact = await db.contact.findUniqueOrThrow({ where: { tenantId_phoneE164: { tenantId: ctx.workspaceId, phoneE164: phone.e164 } } });
    const fill: Prisma.ContactUpdateInput = {};
    if (!contact.phoneType) fill.phoneType = phone.type;
    for (const [k, v] of Object.entries(details) as Array<[keyof typeof details, string | null]>) if (v && !contact[k]) fill[k] = v;
    return Object.keys(fill).length ? db.contact.update({ where: { id: contact.id }, data: fill }) : contact;
  }

  private async assertMember(db: Db, ctx: WorkspaceContext, userId: string, field: string): Promise<void> {
    const member = await db.membership.findFirst({ where: { tenantId: ctx.workspaceId, userId }, select: { userId: true } });
    if (!member) throw invalid(field, 'Choose a member of this workspace.');
  }

  /** Nothing consumes `call_queue` yet; the dialer will, and a lead that stops being callable must leave it. */
  private async cancelQueued(db: Db, leadId: string): Promise<void> {
    await db.callQueue.updateMany({ where: { leadId, state: 'queued' }, data: { state: 'cancelled', blockedReason: 'lead_changed' } });
  }

  private async cancelQueuedForContact(db: Db, ctx: WorkspaceContext, contactId: string): Promise<void> {
    const leads = await db.lead.findMany({ where: { contactId, tenantId: ctx.workspaceId }, select: { id: true } });
    await db.callQueue.updateMany({ where: { leadId: { in: leads.map((l) => l.id) }, state: 'queued' }, data: { state: 'cancelled', blockedReason: 'dnc' } });
  }

  private async dncPhones(db: Db, ctx: WorkspaceContext, rows: ReadonlyArray<{ contact: { phoneE164: string } }>): Promise<Set<string>> {
    const phones = [...new Set(rows.map((r) => r.contact.phoneE164))];
    if (!phones.length) return new Set();
    const listed = await db.dncEntry.findMany({ where: { tenantId: ctx.workspaceId, e164: { in: phones } }, select: { e164: true } });
    return new Set(listed.map((d) => d.e164));
  }

  /** Co-members only (`users_read_co_members`): someone who has left reads as no one. */
  private async memberNames(db: Db, ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const users = await db.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, email: true } });
    return new Map(users.map((u) => [u.id, u.name ?? u.email]));
  }

  private async csvNames(db: Db, ctx: WorkspaceContext): Promise<LeadCsvNames> {
    const [funnels, stages, lists, members] = await Promise.all([
      db.funnel.findMany({ where: { tenantId: ctx.workspaceId }, select: { id: true, name: true } }),
      db.stage.findMany({ where: { tenantId: ctx.workspaceId }, select: { id: true, name: true } }),
      db.leadList.findMany({ where: { tenantId: ctx.workspaceId }, select: { id: true, name: true } }),
      db.membership.findMany({ where: { tenantId: ctx.workspaceId }, select: { user: { select: { id: true, email: true } } } }),
    ]);
    return {
      funnels: new Map(funnels.map((f) => [f.id, f.name])),
      stages: new Map(stages.map((s) => [s.id, s.name])),
      lists: new Map(lists.map((l) => [l.id, l.name])),
      owners: new Map(members.map((m) => [m.user.id, m.user.email])),
    };
  }

  private activity(db: Db, ctx: WorkspaceContext, leadId: string, type: string, payload: Record<string, unknown>) {
    return db.leadActivity.create({ data: { tenantId: ctx.workspaceId, leadId, type, payloadJson: json(payload), actorType: 'user', actorUserId: ctx.userId } });
  }

  private async audit(db: Db, ctx: WorkspaceContext, action: string, leadId: string | null, meta: Record<string, unknown>): Promise<void> {
    await db.auditLog.create({
      data: { tenantId: ctx.workspaceId, actorUserId: ctx.userId, action, targetType: 'lead', targetId: leadId, ip: ctx.ip ?? null, metaJson: json({ ...meta, request_id: ctx.requestId ?? null }) },
    });
  }

  /**
   * One live lead per contact per funnel is the database's rule (`leads_one_live_per_contact_funnel_idx`).
   * The services look first; this turns the race the look cannot close into the same answer.
   */
  private async unique<T>(field: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (isUniqueViolation(error)) throw leadExists(field);
      throw error;
    }
  }

  /** Frames go out after the commit; `publish` never throws and never waits past its budget. */
  private announce(ctx: WorkspaceContext, changes: Change[]): void {
    for (const c of changes) void this.events.publish(ctx.workspaceId, `lead:${c.leadId}`, c.type, { lead_id: c.leadId });
  }
}

/** A browser's clock may run a little ahead of ours. */
const CONSENT_CLOCK_SLACK_MS = 5 * 60_000;

type ConsentRow = { source: string; givenBy: string | null; capturedAt: Date | null; evidenceText: string | null; attestedByUserId: string | null; createdAt: Date };

/**
 * The consent the lead holds: its newest grant. A lead that took its consent from a hand-off or
 * a merge has no record of its own, and reads from its own columns.
 */
function consentOf(lead: LeadRow, grant: ConsentRow | null, names: ReadonlyMap<string, string>): LeadConsent | null {
  const source = grantedConsentSource.safeParse(lead.consentSource);
  if (!source.success) return null;
  const own = grant && grant.source === source.data ? grant : null;
  return {
    source: source.data,
    given_by: own?.givenBy ?? null,
    given_at: (own?.capturedAt ?? lead.consentAt)?.toISOString() ?? null,
    evidence: own?.evidenceText ?? null,
    recorded_by_user_id: own?.attestedByUserId ?? null,
    recorded_by_name: own?.attestedByUserId ? (names.get(own.attestedByUserId) ?? null) : null,
    recorded_at: (own?.createdAt ?? lead.createdAt).toISOString(),
  };
}

function settled(): AppError {
  return new AppError('CONSENT_SUGGESTION_SETTLED', 'This suggestion is no longer waiting. Reload to see the lead as it is now.');
}

function toSuggestion(row: Prisma.ConsentSuggestionGetPayload<object>, viewerRole: WorkspaceContext['role']): ConsentSuggestion {
  return {
    id: row.id,
    call_id: row.callId,
    call_at: row.callAt.toISOString(),
    agent_question: row.agentQuestion,
    caller_words: row.callerWords ?? '',
    caller_number: row.callerNumber && viewerRole === 'viewer' ? (maskNumber(row.callerNumber) ?? null) : row.callerNumber,
    expires_at: row.expiresAt.toISOString(),
    created_at: row.createdAt.toISOString(),
  };
}

function invalid(field: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', message, [{ field, message }]);
}

function manualField(value: string | number | boolean, now: Date): LeadField {
  return { value, origin: 'manual', confidence: null, confirmed: true, call_id: null, updated_at: now.toISOString() };
}

function moveStage(stage: StageRow) {
  return { funnel_id: stage.funnelId, type: stage.type, position: stage.position, deleted: stage.deletedAt !== null };
}

function dedupe(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
}

const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);


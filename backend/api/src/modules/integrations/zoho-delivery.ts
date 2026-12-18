import { Injectable } from '@nestjs/common';
import { adminDb } from '@portal/db';
import type { IntegrationEvent } from '@portal/schemas';
import { type DeliveryRow, type DeliverySender, type SendFailure, type Settled, dncListed, factsOf } from './delivery-sender';
import { type ZohoAccess, ZohoConnectionService } from './zoho-connection.service';
import { zohoDncValue, zohoFillEmpty, zohoLookup, zohoNewLeadFields, zohoOwnValues, zohoStandardFields } from './zoho-lead';
import { ZohoGateway, ZohoRejected, ZohoUnavailable, type ZohoValues } from './zoho.gateway';

const PROVIDER = 'zoho';
const STAGE_EVENT = 'lead.stage_changed';
const DNC_EVENT: IntegrationEvent = 'lead.dnc_changed';

/**
 * What one outbox row is in Zoho CRM: a lead in its Leads module, found or made (ADR 0056,
 * Zoho). The same order as HubSpot's sender: the stored link, else another lead of the same
 * person, else a search by email, else by phone; one match is written to, none makes a lead,
 * several change nothing.
 */
@Injectable()
export class ZohoDeliverySender implements DeliverySender<ZohoAccess> {
  readonly provider = PROVIDER;

  constructor(
    private readonly connections: ZohoConnectionService,
    private readonly zoho: ZohoGateway,
  ) {}

  open(tenantId: string): Promise<ZohoAccess> {
    return this.connections.accessFor(tenantId);
  }

  async send(access: ZohoAccess, row: DeliveryRow, marksDnc: boolean): Promise<Settled> {
    try {
      return row.event === DNC_EVENT ? await this.sendDnc(access, row) : await this.sendEvent(access, row, marksDnc);
    } catch (error) {
      // Zoho stopped honouring a token before its hour was up: the next try asks for a new one.
      if (error instanceof ZohoUnavailable && error.status === 401) this.connections.forgetToken(access);
      throw error;
    }
  }

  markDelivered(tenantId: string, connectionId: string, now: Date): Promise<void> {
    return this.connections.markDelivered(tenantId, connectionId, now);
  }

  failure(error: unknown): SendFailure | null {
    if (error instanceof ZohoRejected) return { kind: 'rejected', status: error.status };
    if (error instanceof ZohoUnavailable) return { kind: 'unavailable', retryAfterMs: error.retryAfterMs };
    return null;
  }

  private async sendEvent(access: ZohoAccess, row: DeliveryRow, marksDnc: boolean): Promise<Settled> {
    const facts = await factsOf(row);
    if (!facts) return { status: 'skipped', reason: 'lead_gone' };
    const { apiDomain, accessToken: token } = access;
    const names = await this.connections.fieldsFor(access);
    const stage = zohoOwnValues(names, facts.event);
    const own: ZohoValues = { ...stage, ...(marksDnc ? zohoDncValue(names, await dncListed(row.tenantId, facts.person.phoneE164)) : {}) };
    const writesOwn = Object.keys(own).length > 0;
    // The stage lives in our own fields. An account that cannot have them has nowhere to put a stage change.
    if (Object.keys(stage).length === 0 && row.event === STAGE_EVENT) return { status: 'skipped', reason: 'fields_unavailable' };

    const link = await adminDb.integrationLink.findUnique({ where: { tenantId_provider_leadId: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId } } });
    if (link) {
      if (!writesOwn || (await this.zoho.updateLead(apiDomain, token, link.externalId, own)) === 'updated') return { status: 'sent', externalId: link.externalId };
      // Converted to a contact in Zoho: the business moved this person on, and we do not start them again as a new lead.
      if (await this.zoho.isConverted(apiDomain, token, link.externalId)) return { status: 'skipped', reason: 'converted' };
      // Deleted in Zoho: the lead is looked for again, as if never sent.
      await adminDb.integrationLink.deleteMany({ where: { id: link.id } });
    }
    const shared = await this.sharedLead(access, row, own, link?.externalId);
    if (shared) return { status: 'sent', externalId: shared };

    const lookup = zohoLookup(facts.person);
    const matches = lookup ? await this.zoho.findLeads(apiDomain, token, lookup) : [];
    if (matches.length > 1) return { status: 'ambiguous', reason: lookup?.email ? 'several_by_email' : 'several_by_phone' };
    const match = matches[0];
    let externalId: string;
    if (match) {
      const fields = { ...zohoFillEmpty(match.fields, zohoStandardFields(facts.person)), ...own };
      // Found and gone in the same breath: the next try looks again.
      if (Object.keys(fields).length > 0 && (await this.zoho.updateLead(apiDomain, token, match.id, fields)) === 'gone') throw new ZohoUnavailable('update', 404, 'gone_after_match');
      externalId = match.id;
    } else {
      const made = await this.zoho.createLead(apiDomain, token, { ...zohoNewLeadFields(facts.person), ...own });
      if ('duplicateOf' in made) {
        // Zoho already holds this person and its search had not shown them yet: theirs is the lead, and only our own fields go onto it.
        if (writesOwn && (await this.zoho.updateLead(apiDomain, token, made.duplicateOf, own)) === 'gone') throw new ZohoUnavailable('update', 404, 'gone_after_match');
        externalId = made.duplicateOf;
      } else {
        externalId = made.id;
      }
    }
    await this.link(row, externalId);
    return { status: 'sent', externalId };
  }

  /**
   * A do-not-call change (ADR 0056). The Zoho lead is marked with where the number stands on
   * the list **now**, so a row for an add that is sent after the remove still ends right. Only
   * a lead that exists in Zoho is marked: one match by the stored link, email or phone. No
   * lead is made to carry a do-not-call mark alone, and a converted one is left as it is.
   */
  private async sendDnc(access: ZohoAccess, row: DeliveryRow): Promise<Settled> {
    const lead = await adminDb.lead.findFirst({
      where: { id: row.leadId, tenantId: row.tenantId, deletedAt: null, mergedIntoId: null },
      select: { contact: { select: { firstName: true, lastName: true, email: true, phoneE164: true } } },
    });
    if (!lead) return { status: 'skipped', reason: 'lead_gone' };
    const { apiDomain, accessToken: token } = access;
    const own = zohoDncValue(await this.connections.fieldsFor(access), await dncListed(row.tenantId, lead.contact.phoneE164));
    if (Object.keys(own).length === 0) return { status: 'skipped', reason: 'fields_unavailable' };

    const link = await adminDb.integrationLink.findUnique({ where: { tenantId_provider_leadId: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId } } });
    if (link) {
      if ((await this.zoho.updateLead(apiDomain, token, link.externalId, own)) === 'updated') return { status: 'sent', externalId: link.externalId };
      if (await this.zoho.isConverted(apiDomain, token, link.externalId)) return { status: 'skipped', reason: 'converted' };
      await adminDb.integrationLink.deleteMany({ where: { id: link.id } });
    }
    const shared = await this.sharedLead(access, row, own, link?.externalId);
    if (shared) return { status: 'sent', externalId: shared };
    const lookup = zohoLookup(lead.contact);
    const matches = lookup ? await this.zoho.findLeads(apiDomain, token, lookup) : [];
    if (matches.length > 1) return { status: 'ambiguous', reason: lookup?.email ? 'several_by_email' : 'several_by_phone' };
    const match = matches[0];
    if (!match) return { status: 'skipped', reason: 'no_contact' };
    if ((await this.zoho.updateLead(apiDomain, token, match.id, own)) === 'gone') throw new ZohoUnavailable('update', 404, 'gone_after_match');
    await this.link(row, match.id);
    return { status: 'sent', externalId: match.id };
  }

  /**
   * The Zoho lead another lead of the same person is linked to, written to and linked to this
   * lead as well. A hand-off leaves one person with a lead in each funnel, and Zoho's search
   * lags behind a create, so looking the second lead up could miss the one the first just
   * made and make another. Null when no other lead is linked, or its Zoho lead is gone.
   */
  private async sharedLead(access: ZohoAccess, row: DeliveryRow, own: ZohoValues, tried?: string): Promise<string | null> {
    const lead = await adminDb.lead.findFirst({ where: { id: row.leadId, tenantId: row.tenantId }, select: { contactId: true } });
    if (!lead) return null;
    const others = await adminDb.lead.findMany({ where: { tenantId: row.tenantId, contactId: lead.contactId, id: { not: row.leadId } }, select: { id: true } });
    if (others.length === 0) return null;
    const theirs = await adminDb.integrationLink.findFirst({
      where: { tenantId: row.tenantId, provider: PROVIDER, leadId: { in: others.map((o) => o.id) } },
      orderBy: { createdAt: 'desc' },
    });
    // A dead link of the other lead is left for that lead's own next send to clear.
    if (!theirs || theirs.externalId === tried) return null;
    if (Object.keys(own).length > 0 && (await this.zoho.updateLead(access.apiDomain, access.accessToken, theirs.externalId, own)) !== 'updated') return null;
    await this.link(row, theirs.externalId);
    return theirs.externalId;
  }

  private async link(row: DeliveryRow, externalId: string): Promise<void> {
    await adminDb.integrationLink.upsert({
      where: { tenantId_provider_leadId: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId } },
      create: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId, externalId },
      update: { externalId },
    });
  }
}

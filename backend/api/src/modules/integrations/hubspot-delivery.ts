import { Injectable } from '@nestjs/common';
import { adminDb } from '@portal/db';
import type { IntegrationEvent } from '@portal/schemas';
import { type DeliveryRow, type DeliverySender, type SendFailure, type Settled, dncListed, factsOf } from './delivery-sender';
import { type HubSpotAccess, HubSpotConnectionService } from './hubspot-connection.service';
import { contactLookup, dncProperties, fillEmpty, ownProperties, standardProperties } from './hubspot-contact';
import { HubSpotGateway, HubSpotRejected, HubSpotUnavailable } from './hubspot.gateway';

const PROVIDER = 'hubspot';
const DNC_EVENT: IntegrationEvent = 'lead.dnc_changed';

/** What one outbox row is in HubSpot: a contact, found or made (ADR 0055 §5, §6). */
@Injectable()
export class HubSpotDeliverySender implements DeliverySender<HubSpotAccess> {
  readonly provider = PROVIDER;

  constructor(
    private readonly connections: HubSpotConnectionService,
    private readonly hubspot: HubSpotGateway,
  ) {}

  open(tenantId: string): Promise<HubSpotAccess> {
    return this.connections.accessFor(tenantId);
  }

  send(access: HubSpotAccess, row: DeliveryRow, marksDnc: boolean): Promise<Settled> {
    return row.event === DNC_EVENT ? this.sendDnc(access, row) : this.sendEvent(access, row, marksDnc);
  }

  markDelivered(tenantId: string, connectionId: string, now: Date): Promise<void> {
    return this.connections.markDelivered(tenantId, connectionId, now);
  }

  failure(error: unknown): SendFailure | null {
    if (error instanceof HubSpotRejected) return { kind: 'rejected', status: error.status };
    if (error instanceof HubSpotUnavailable) return { kind: 'unavailable', retryAfterMs: error.retryAfterMs };
    return null;
  }

  /**
   * One event to HubSpot (ADR 0055 §5, §6). A lead already linked goes to its contact by id.
   * Otherwise the contact is looked for by email, else phone: one match is updated (standard
   * fields only where it has none), none creates a contact, several change nothing.
   */
  private async sendEvent(access: HubSpotAccess, row: DeliveryRow, marksDnc: boolean): Promise<Settled> {
    const facts = await factsOf(row);
    if (!facts) return { status: 'skipped', reason: 'lead_gone' };
    const token = access.accessToken;
    const own = { ...ownProperties(facts.event), ...(marksDnc ? dncProperties(await dncListed(row.tenantId, facts.person.phoneE164)) : {}) };
    const standard = standardProperties(facts.person);

    const link = await adminDb.integrationLink.findUnique({ where: { tenantId_provider_leadId: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId } } });
    if (link) {
      if ((await this.write(token, () => this.hubspot.updateContact(token, link.externalId, own))) === 'updated') return { status: 'sent', externalId: link.externalId };
      // The contact was deleted in HubSpot: the lead is looked for again, as if never sent.
      await adminDb.integrationLink.deleteMany({ where: { id: link.id } });
    }
    const shared = await this.sharedContact(token, row, own, link?.externalId);
    if (shared) return { status: 'sent', externalId: shared };

    const lookup = contactLookup(facts.person);
    const matches = lookup ? await this.hubspot.findContacts(token, lookup) : [];
    if (matches.length > 1) return { status: 'ambiguous', reason: lookup?.email ? 'several_by_email' : 'several_by_phone' };
    const match = matches[0];
    let externalId: string;
    if (match) {
      const result = await this.write(token, () => this.hubspot.updateContact(token, match.id, { ...fillEmpty(match.properties, standard), ...own }));
      // Found and gone in the same breath: the next try looks again.
      if (result === 'gone') throw new HubSpotUnavailable('update', 404, null, 'gone_after_match');
      externalId = match.id;
    } else {
      externalId = await this.write(token, () => this.hubspot.createContact(token, { ...standard, ...own }));
    }
    await this.link(row, externalId);
    return { status: 'sent', externalId };
  }

  /**
   * The contact another lead of the same person is linked to, written to and linked to this
   * lead as well. A hand-off leaves one person with a lead in each funnel; HubSpot's search
   * lags behind a create, so looking the second lead up could miss the contact the first one
   * just made and make another. Null when no other lead is linked, or its contact is gone.
   */
  private async sharedContact(token: string, row: DeliveryRow, own: Record<string, string>, tried?: string): Promise<string | null> {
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
    if ((await this.write(token, () => this.hubspot.updateContact(token, theirs.externalId, own))) !== 'updated') return null;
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

  /**
   * A do-not-call change (ADR 0055 addendum). The contact is marked with where the number
   * stands on the list **now**, so a row for an add that is sent after the remove still ends
   * right. Only a contact that exists is marked: one match by the stored link, email or phone.
   * No contact is made to carry a do-not-call mark alone.
   */
  private async sendDnc(access: HubSpotAccess, row: DeliveryRow): Promise<Settled> {
    const lead = await adminDb.lead.findFirst({
      where: { id: row.leadId, tenantId: row.tenantId, deletedAt: null, mergedIntoId: null },
      select: { contact: { select: { firstName: true, lastName: true, email: true, phoneE164: true } } },
    });
    if (!lead) return { status: 'skipped', reason: 'lead_gone' };
    const token = access.accessToken;
    const own = dncProperties(await dncListed(row.tenantId, lead.contact.phoneE164));

    const link = await adminDb.integrationLink.findUnique({ where: { tenantId_provider_leadId: { tenantId: row.tenantId, provider: PROVIDER, leadId: row.leadId } } });
    if (link) {
      if ((await this.write(token, () => this.hubspot.updateContact(token, link.externalId, own))) === 'updated') return { status: 'sent', externalId: link.externalId };
      await adminDb.integrationLink.deleteMany({ where: { id: link.id } });
    }
    const shared = await this.sharedContact(token, row, own, link?.externalId);
    if (shared) return { status: 'sent', externalId: shared };
    const lookup = contactLookup(lead.contact);
    const matches = lookup ? await this.hubspot.findContacts(token, lookup) : [];
    if (matches.length > 1) return { status: 'ambiguous', reason: lookup?.email ? 'several_by_email' : 'several_by_phone' };
    const match = matches[0];
    if (!match) return { status: 'skipped', reason: 'no_contact' };
    if ((await this.write(token, () => this.hubspot.updateContact(token, match.id, own))) === 'gone') throw new HubSpotUnavailable('update', 404, null, 'gone_after_match');
    await this.link(row, match.id);
    return { status: 'sent', externalId: match.id };
  }

  /**
   * A write that names our own properties. They are made the first time HubSpot refuses one
   * (a 400), then the write is tried once more; a second refusal is the caller's.
   */
  private async write<T>(token: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof HubSpotRejected) || error.status !== 400) throw error;
      await this.hubspot.ensureContactProperties(token);
      return send();
    }
  }
}

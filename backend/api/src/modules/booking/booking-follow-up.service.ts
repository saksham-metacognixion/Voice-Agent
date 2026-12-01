import { Injectable, Logger } from '@nestjs/common';
import { adminDb } from '@portal/db';
import { agentSettings } from '@portal/schemas';
import { portalUrl } from '../../common/env';
import { NotificationsService } from '../notifications';
import { type AttemptRow, type FollowUp, agentUtterances, callerFollowUpEmail, claimsBooking, followUpEmail, followUpOf, lateBookings } from './booking-follow-up';
import { BookingService } from './booking.service';

export type FollowUpOutcome =
  | { outcome: 'skipped'; reason: 'no_call' | 'not_ended' | 'no_booking' }
  | { outcome: 'nothing_to_follow_up'; callId: string }
  | { outcome: 'test_call'; callId: string; falseClaim: boolean }
  | { outcome: 'followed_up'; callId: string; emails: number; callerEmailed: boolean; falseClaim: boolean };

/**
 * ADR 0050, after a call (`booking-follow-up`, queue `calls`): settles the call's open
 * attempts from the calendar, emails the business once about what was not booked (and the
 * caller, when they gave an address), and flags a call where the agent said "booked" with
 * no booking behind it.
 *
 * Safe to run twice: the email is one outbox row per call and recipient, the flag is set once,
 * and what was booked late is read from the rows. A test call is settled and flagged, never emailed about.
 */
@Injectable()
export class BookingFollowUpService {
  private readonly log = new Logger(BookingFollowUpService.name);

  constructor(
    private readonly bookings: BookingService,
    private readonly notifications: NotificationsService,
  ) {}

  async run(callId: string): Promise<FollowUpOutcome> {
    const call = await adminDb.call.findUnique({
      where: { id: callId },
      select: { id: true, tenantId: true, status: true, isTest: true, endedAt: true, agentId: true, agentVersion: true, transcriptJson: true, transcriptText: true, bookingMismatchAt: true },
    });
    if (!call) return { outcome: 'skipped', reason: 'no_call' };
    if (call.status === 'registered' || call.status === 'in_progress') return { outcome: 'skipped', reason: 'not_ended' };
    const workspaceId = call.tenantId;

    const attempted = await adminDb.booking.count({ where: { tenantId: workspaceId, callId } });
    const version = await this.versionFacts(call.agentId, call.agentVersion);
    if (attempted === 0 && !version.bookingOn) return { outcome: 'skipped', reason: 'no_booking' };

    const { late } = await this.bookings.settleCall(workspaceId, callId);
    const stored = await adminDb.booking.findMany({ where: { tenantId: workspaceId, callId }, orderBy: { createdAt: 'asc' } });
    const rows = stored as AttemptRow[];
    const followUp = followUpOf(rows, lateBookings(rows, call.endedAt, late));
    // A booking still unknown may yet be in the calendar, so it is not called a false claim.
    const backed = rows.some((row) => row.status === 'confirmed' || row.status === 'pending');
    const falseClaim = !backed && claimsBooking(agentUtterances(call.transcriptJson, call.transcriptText));
    if (falseClaim && !call.bookingMismatchAt) {
      await adminDb.call.updateMany({ where: { id: callId, bookingMismatchAt: null }, data: { bookingMismatchAt: new Date() } });
      this.log.warn(`call ${callId} (${workspaceId}): the agent said an appointment was booked and none was made`);
    }

    // Nobody is waiting to be called back after a test, and the address typed in one is the tester's own.
    if (call.isTest || stored.some((row) => row.source === 'test')) return { outcome: 'test_call', callId, falseClaim };

    const tenant = await adminDb.tenant.findUnique({ where: { id: workspaceId }, select: { name: true, timezone: true } });
    if (!tenant) return { outcome: 'nothing_to_follow_up', callId };
    let emails = 0;
    for (const recipient of await this.notifications.recipients(workspaceId)) {
      const email = followUpEmail({ businessName: tenant.name, recipientName: recipient.name, timeZone: tenant.timezone, followUp, falseClaim, callUrl: `${portalUrl()}/app/calls/?call=${encodeURIComponent(callId)}` });
      if (!email) return { outcome: 'nothing_to_follow_up', callId };
      const sent = await this.notifications.deliver({
        workspaceId,
        userId: recipient.userId,
        kind: 'booking_follow_up',
        dedupeKey: `booking_follow_up:${callId}:${recipient.userId}`,
        email: { to: recipient.email, ...email },
        payload: { call_id: callId, not_booked: followUp.notBooked.length, booked_late: followUp.bookedLate.length, unknown: followUp.unknown.length, false_claim: falseClaim },
      });
      if (sent.outcome === 'sent') emails += 1;
    }
    return { outcome: 'followed_up', callId, emails, callerEmailed: await this.emailCaller(workspaceId, callId, tenant, version.language, followUp), falseClaim };
  }

  /** One email per call to the address the caller gave, in the call's language. Unverified: it was taken by voice. */
  private async emailCaller(workspaceId: string, callId: string, tenant: { name: string; timezone: string }, language: string, followUp: FollowUp): Promise<boolean> {
    const email = callerFollowUpEmail({ businessName: tenant.name, timeZone: tenant.timezone, language, followUp });
    if (!email) return false;
    const sent = await this.notifications.deliver({
      workspaceId,
      userId: null,
      kind: 'booking_follow_up_caller',
      dedupeKey: `booking_follow_up_caller:${callId}`,
      email,
      payload: { call_id: callId },
    });
    return sent.outcome === 'sent';
  }

  /** The booking switch and main language of the version that took the call. A call with no version on record reads off, English. */
  private async versionFacts(agentId: string | null, versionNo: number | null): Promise<{ bookingOn: boolean; language: string }> {
    if (!agentId || versionNo === null) return { bookingOn: false, language: 'en-US' };
    const version = await adminDb.agentVersion.findUnique({ where: { agentId_versionNo: { agentId, versionNo } }, select: { settingsJson: true } });
    const settings = agentSettings.partial().safeParse(version?.settingsJson ?? {});
    return { bookingOn: settings.success && settings.data.booking_enabled === true, language: (settings.success && settings.data.primary_language) || 'en-US' };
  }
}

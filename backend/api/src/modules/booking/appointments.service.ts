import { Injectable } from '@nestjs/common';
import { withWorkspace } from '@portal/db';
import type { AppointmentItem, AppointmentsQuery, Page } from '@portal/schemas';
import { cursorArgs, toPage } from '../../common/pagination';
import type { WorkspaceContext } from '../auth';

/** GET /booking/appointments: the workspace's booking attempts, as its own rows have them. */
@Injectable()
export class AppointmentsService {
  async list(ctx: WorkspaceContext, query: AppointmentsQuery, now = new Date()): Promise<Page<AppointmentItem>> {
    return withWorkspace(ctx, async (db) => {
      const rows = await db.booking.findMany({
        ...cursorArgs(query),
        where:
          query.view === 'upcoming'
            ? { tenantId: ctx.workspaceId, status: { in: ['confirmed', 'pending'] }, endsAt: { gt: now } }
            : { tenantId: ctx.workspaceId },
        orderBy: query.view === 'upcoming' ? [{ startsAt: 'asc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const page = toPage(rows, query);
      // A booking made in a text chat or on a call whose row never arrived has no call to open.
      const callIds = page.items.map((row) => row.callId).filter((id): id is string => id !== null);
      const calls = callIds.length ? await db.call.findMany({ where: { tenantId: ctx.workspaceId, id: { in: callIds } }, select: { id: true } }) : [];
      const known = new Set(calls.map((call) => call.id));
      return {
        next_cursor: page.next_cursor,
        items: page.items.map((row) => ({
          id: row.id,
          status: row.status,
          starts_at: row.startsAt.toISOString(),
          ends_at: row.endsAt.toISOString(),
          timezone: row.timezone,
          caller_name: row.callerName,
          caller_phone: row.callerPhone,
          caller_email: row.callerEmail,
          failure_reason: row.status === 'failed' ? row.failureReason : null,
          call_id: row.callId && known.has(row.callId) ? row.callId : null,
          created_at: row.createdAt.toISOString(),
        })),
      };
    });
  }
}

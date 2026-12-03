import { Injectable } from '@nestjs/common';
import { type Prisma, withWorkspace } from '@portal/db';
import {
  type BookingSettings,
  type BookingSettingsResponse,
  bookingSettings,
  bookingSettingsInput,
  businessHours,
  defaultBookingSettings,
  isTimeZone,
} from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';

/** What availability and booking read before anything else: the saved settings and the zone they are in. */
export interface BookingContext {
  /** The workspace's name, as the caller's invitation names it. */
  businessName: string;
  /** Null until the workspace has saved its booking settings. */
  settings: BookingSettings | null;
  timezone: string;
  /** `tenants.country`: the region a number said without its country code is read in. */
  country: string | null;
  /** False when Intl cannot read `tenants.timezone`: no local time can be worked out. */
  timezoneValid: boolean;
  updatedAt: Date | null;
}

type SettingsRow = Prisma.BookingSettingGetPayload<object>;

function fromRow(row: SettingsRow): BookingSettings | null {
  const parsed = bookingSettings.safeParse({
    appointment_minutes: row.appointmentMinutes,
    buffer_before_minutes: row.bufferBeforeMinutes,
    buffer_after_minutes: row.bufferAfterMinutes,
    min_notice_minutes: row.minNoticeMinutes,
    max_days_ahead: row.maxDaysAhead,
    hours: row.hoursJson,
  });
  // A row this version cannot read is treated as not saved: nothing is booked from a guess.
  return parsed.success ? parsed.data : null;
}

/**
 * ADR 0052: appointment length, buffers and booking hours, one row per workspace. Any
 * member reads them; an owner or admin saves them. Nothing here talks to the calendar.
 */
@Injectable()
export class BookingSettingsService {
  async context(workspaceId: string): Promise<BookingContext> {
    const { tenant, row } = await withWorkspace(workspaceId, async (db) => ({
      tenant: await db.tenant.findUniqueOrThrow({ where: { id: workspaceId }, select: { timezone: true, name: true, country: true } }),
      row: await db.bookingSetting.findUnique({ where: { tenantId: workspaceId } }),
    }));
    return { settings: row ? fromRow(row) : null, businessName: tenant.name, timezone: tenant.timezone, country: tenant.country ?? null, timezoneValid: isTimeZone(tenant.timezone), updatedAt: row?.updatedAt ?? null };
  }

  /** GET /booking/settings. Before a first save the answer is a proposal, marked `saved: false`. */
  async get(ctx: WorkspaceContext): Promise<BookingSettingsResponse> {
    const { tenant, row } = await withWorkspace(ctx, async (db) => ({
      tenant: await db.tenant.findUniqueOrThrow({ where: { id: ctx.workspaceId }, select: { timezone: true, businessHoursJson: true } }),
      row: await db.bookingSetting.findUnique({ where: { tenantId: ctx.workspaceId } }),
    }));
    const saved = row ? fromRow(row) : null;
    if (saved) return { saved: true, settings: saved, timezone: tenant.timezone, updated_at: row!.updatedAt.toISOString() };
    const workspaceHours = businessHours.safeParse(tenant.businessHoursJson);
    return { saved: false, settings: defaultBookingSettings(workspaceHours.success ? workspaceHours.data : null), timezone: tenant.timezone, updated_at: null };
  }

  /** PUT /booking/settings: the whole set, replaced. */
  async put(ctx: WorkspaceContext, body: unknown): Promise<BookingSettingsResponse> {
    const settings = bookingSettingsInput.parse(body ?? {});
    const data = {
      appointmentMinutes: settings.appointment_minutes,
      bufferBeforeMinutes: settings.buffer_before_minutes,
      bufferAfterMinutes: settings.buffer_after_minutes,
      minNoticeMinutes: settings.min_notice_minutes,
      maxDaysAhead: settings.max_days_ahead,
      hoursJson: settings.hours as unknown as Prisma.InputJsonValue,
      updatedBy: ctx.userId,
    };
    await withWorkspace(ctx, async (db) => {
      const tenant = await db.tenant.findUniqueOrThrow({ where: { id: ctx.workspaceId }, select: { timezone: true } });
      // The hours are wall-clock times: without a zone we can read they mean nothing.
      if (!isTimeZone(tenant.timezone)) throw new AppError('WORKSPACE_TIMEZONE_INVALID', 'Set the workspace time zone in Settings before saving booking hours.');
      const before = await db.bookingSetting.findUnique({ where: { tenantId: ctx.workspaceId }, select: { tenantId: true } });
      await db.bookingSetting.upsert({ where: { tenantId: ctx.workspaceId }, create: { tenantId: ctx.workspaceId, ...data }, update: data });
      await db.auditLog.create({
        data: {
          tenantId: ctx.workspaceId,
          actorUserId: ctx.userId,
          action: before ? 'booking.settings_updated' : 'booking.settings_saved',
          targetType: 'booking_settings',
          targetId: ctx.workspaceId,
          ip: ctx.ip ?? null,
          metaJson: {
            appointment_minutes: settings.appointment_minutes,
            buffer_before_minutes: settings.buffer_before_minutes,
            buffer_after_minutes: settings.buffer_after_minutes,
            min_notice_minutes: settings.min_notice_minutes,
            max_days_ahead: settings.max_days_ahead,
            days_open: Object.entries(settings.hours.days)
              .filter(([, intervals]) => intervals && intervals.length > 0)
              .map(([day]) => day),
            request_id: ctx.requestId ?? null,
          },
        },
      });
    });
    return this.get(ctx);
  }
}

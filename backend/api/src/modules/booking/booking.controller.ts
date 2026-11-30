import { Body, Controller, Get, Put, Query } from '@nestjs/common';
import { type AvailabilityResponse, type BookingSettingsResponse, availabilityQuery } from '@portal/schemas';
import { Ctx, Roles } from '../auth';
import type { WorkspaceContext } from '../auth';
import { AvailabilityService } from './availability.service';
import { BookingSettingsService } from './booking-settings.service';

/**
 * ADR 0052: what the business sets for booking, and the free times that follow from it.
 * Reading is any member's; saving the settings commits the business and is owner/admin.
 * There is no route that books: the agent's tool call is its own subtask (ADR 0050).
 */
@Controller('booking')
export class BookingController {
  constructor(
    private readonly settings: BookingSettingsService,
    private readonly availability: AvailabilityService,
  ) {}

  @Get('settings')
  getSettings(@Ctx() ctx: WorkspaceContext): Promise<BookingSettingsResponse> {
    return this.settings.get(ctx);
  }

  @Put('settings')
  @Roles('owner', 'admin')
  putSettings(@Ctx() ctx: WorkspaceContext, @Body() body: unknown): Promise<BookingSettingsResponse> {
    return this.settings.put(ctx, body);
  }

  @Get('availability')
  free(@Ctx() ctx: WorkspaceContext, @Query() query: Record<string, unknown>): Promise<AvailabilityResponse> {
    return this.availability.forDates(ctx, availabilityQuery.parse(query ?? {}));
  }
}

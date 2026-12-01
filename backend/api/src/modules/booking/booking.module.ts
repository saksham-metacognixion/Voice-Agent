import { Module, type OnModuleInit } from '@nestjs/common';
import type { Job } from 'bullmq';
import { CalendarModule } from '../calendar';
import { type BookingFollowUpJob, JOBS, JobHandlerRegistry, QUEUES } from '../jobs';
import { NotificationsModule } from '../notifications';
import { RetellModule } from '../retell';
import { AppointmentsService } from './appointments.service';
import { AvailabilityService } from './availability.service';
import { BookingFollowUpService } from './booking-follow-up.service';
import { BookingToolsController } from './booking-tools.controller';
import { BookingToolsService } from './booking-tools.service';
import { BookingController } from './booking.controller';
import { BookingSettingsService } from './booking-settings.service';
import { BookingService } from './booking.service';

/**
 * ADR 0052: booking settings, free times and the booking itself. Sits above `calendar`
 * (for the connection and the gateway), `retell` (the tool requests' signature) and the
 * global `redis` module; nothing imports it. The agent's tool routes and the after-call
 * follow-up job (ADR 0050) are here.
 */
@Module({
  imports: [CalendarModule, RetellModule, NotificationsModule],
  controllers: [BookingController, BookingToolsController],
  providers: [BookingSettingsService, AvailabilityService, AppointmentsService, BookingService, BookingToolsService, BookingFollowUpService],
  exports: [BookingSettingsService, AvailabilityService, BookingService, BookingFollowUpService],
})
export class BookingModule implements OnModuleInit {
  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly followUp: BookingFollowUpService,
  ) {}

  onModuleInit(): void {
    this.registry.register<BookingFollowUpJob>(QUEUES.calls, JOBS.bookingFollowUp, (job: Job<BookingFollowUpJob>) => this.followUp.run(job.data.callId));
  }
}

import { Module } from '@nestjs/common';
import { CalendarModule } from '../calendar';
import { AvailabilityService } from './availability.service';
import { BookingController } from './booking.controller';
import { BookingSettingsService } from './booking-settings.service';
import { BookingService } from './booking.service';

/**
 * ADR 0052: booking settings, free times and the booking itself. Sits above `calendar`
 * (for the connection and the gateway) and the global `redis` module; nothing imports it
 * yet. The agent's tool route will call `AvailabilityService` and `BookingService`.
 */
@Module({
  imports: [CalendarModule],
  controllers: [BookingController],
  providers: [BookingSettingsService, AvailabilityService, BookingService],
  exports: [BookingSettingsService, AvailabilityService, BookingService],
})
export class BookingModule {}

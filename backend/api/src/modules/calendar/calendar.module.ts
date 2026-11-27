import { Module } from '@nestjs/common';
import { CalendarController, GoogleCallbackController } from './calendar.controller';
import { CalendarService } from './calendar.service';
import { GoogleCalendarGateway } from './google-calendar.gateway';
import { GoogleConfig } from './google.config';

/**
 * ADR 0051: the business's own Google Calendar. Only `GoogleCalendarGateway` talks to
 * Google. Depends on the global `crypto` and `redis` modules and nothing else; the booking
 * module will import it for `CalendarService.accessFor`.
 */
@Module({
  controllers: [CalendarController, GoogleCallbackController],
  // A factory: the constructor's `env` parameter is for tests, not for the injector.
  providers: [{ provide: GoogleConfig, useFactory: () => new GoogleConfig() }, GoogleCalendarGateway, CalendarService],
  exports: [CalendarService, GoogleCalendarGateway],
})
export class CalendarModule {}

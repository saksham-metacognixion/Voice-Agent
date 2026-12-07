import { Module } from '@nestjs/common';
import { PlatformConfigModule } from '../config';
import { FunnelsController } from './funnels.controller';
import { FunnelsService } from './funnels.service';

/** Leads (CRM spec, ADR 0053). Funnels and stages so far; nothing here places a call. */
@Module({
  imports: [PlatformConfigModule],
  controllers: [FunnelsController],
  providers: [FunnelsService],
  exports: [FunnelsService],
})
export class LeadsModule {}

import { Module } from '@nestjs/common';
import { PlatformConfigModule } from '../config';
import { FunnelsController } from './funnels.controller';
import { FunnelsService } from './funnels.service';
import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';

/** Leads (CRM spec, ADR 0053): funnels, stages and leads. Nothing here places a call. */
@Module({
  imports: [PlatformConfigModule],
  controllers: [FunnelsController, LeadsController],
  providers: [FunnelsService, LeadsService],
  exports: [FunnelsService],
})
export class LeadsModule {}

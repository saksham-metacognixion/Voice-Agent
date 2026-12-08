import { Module } from '@nestjs/common';
import { PlatformConfigModule } from '../config';
import { NotificationsModule } from '../notifications';
import { PromptingModule } from '../prompting';
import { FunnelsController } from './funnels.controller';
import { FunnelsService } from './funnels.service';
import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';
import { StuckLeadsService } from './stuck-leads.service';
import { TestDecisionService } from './test-decision.service';

/**
 * Leads (CRM spec, ADR 0053): funnels, stages, leads, the stuck detector the `scheduled`
 * module runs, and the transcript test, which borrows the generation provider from
 * `prompting`. Nothing here places a call.
 */
@Module({
  imports: [PlatformConfigModule, NotificationsModule, PromptingModule],
  controllers: [FunnelsController, LeadsController],
  providers: [FunnelsService, LeadsService, StuckLeadsService, TestDecisionService],
  exports: [FunnelsService, StuckLeadsService],
})
export class LeadsModule {}

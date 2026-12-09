import { Module, type OnModuleInit } from '@nestjs/common';
import type { Job } from 'bullmq';
import { PlatformConfigModule } from '../config';
import { JOBS, JobHandlerRegistry, LEAD_POSTCALL_ATTEMPTS, type LeadPostcallJob, QUEUES } from '../jobs';
import { NotificationsModule } from '../notifications';
import { PromptingModule } from '../prompting';
import { FunnelsController } from './funnels.controller';
import { FunnelsService } from './funnels.service';
import { LeadPostcallService } from './lead-postcall.service';
import { LeadRulesService } from './lead-rules.service';
import { LeadsController } from './leads.controller';
import { LeadsService } from './leads.service';
import { StuckLeadsService } from './stuck-leads.service';
import { TestDecisionService } from './test-decision.service';

/**
 * Leads (CRM spec, ADR 0053): funnels, stages, leads, the stuck detector, time rules and hand-offs the
 * `scheduled` module runs, and the transcript test, which borrows the generation provider from
 * `prompting`. Nothing here places a call. The post-call job (`lead-postcall`, its own queue) is
 * registered here, so the API and the worker resolve the same handler.
 */
@Module({
  imports: [PlatformConfigModule, NotificationsModule, PromptingModule],
  controllers: [FunnelsController, LeadsController],
  providers: [FunnelsService, LeadsService, StuckLeadsService, LeadRulesService, LeadPostcallService, TestDecisionService],
  exports: [FunnelsService, StuckLeadsService, LeadRulesService, LeadPostcallService],
})
export class LeadsModule implements OnModuleInit {
  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly postcall: LeadPostcallService,
  ) {}

  onModuleInit(): void {
    this.registry.register<LeadPostcallJob>(QUEUES.leads, JOBS.leadPostcall, (job: Job<LeadPostcallJob>) =>
      this.postcall.process(job.data.callId, { lastAttempt: job.attemptsMade + 1 >= (job.opts.attempts ?? LEAD_POSTCALL_ATTEMPTS) }),
    );
  }
}

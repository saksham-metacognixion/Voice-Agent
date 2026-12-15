import { Module, type OnModuleInit } from '@nestjs/common';
import type { Job } from 'bullmq';
import { PlatformConfigModule } from '../config';
import { type IntegrationDeliveryJob, JOBS, JobHandlerRegistry, QUEUES } from '../jobs';
import { AutomationsService } from './automations.service';
import { HubSpotConnectionService } from './hubspot-connection.service';
import { HubSpotConfig } from './hubspot.config';
import { HubSpotGateway } from './hubspot.gateway';
import { IntegrationDeliveryService } from './integration-delivery.service';
import { AutomationsController, HubSpotCallbackController, IntegrationsController } from './integrations.controller';

/**
 * The integrations catalogue, its switches, the HubSpot connection and the sending of lead
 * events over it (ADR 0055). Only `HubSpotGateway` talks to HubSpot. Imports `config` (and
 * the global `crypto`, `redis` and `jobs`); only `scheduled` imports it, for the outbox tick.
 */
@Module({
  imports: [PlatformConfigModule],
  controllers: [AutomationsController, IntegrationsController, HubSpotCallbackController],
  // A factory: the constructor's `env` parameter is for tests, not for the injector.
  providers: [{ provide: HubSpotConfig, useFactory: () => new HubSpotConfig() }, HubSpotGateway, HubSpotConnectionService, AutomationsService, IntegrationDeliveryService],
  exports: [HubSpotConnectionService, IntegrationDeliveryService],
})
export class IntegrationsModule implements OnModuleInit {
  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly deliveries: IntegrationDeliveryService,
  ) {}

  onModuleInit(): void {
    this.registry.register<IntegrationDeliveryJob>(QUEUES.integrations, JOBS.integrationDelivery, (job: Job<IntegrationDeliveryJob>) =>
      this.deliveries.sendForLead(job.data.tenantId, job.data.leadId),
    );
  }
}

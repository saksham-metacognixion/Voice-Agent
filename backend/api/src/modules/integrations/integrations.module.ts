import { Module, type OnModuleInit } from '@nestjs/common';
import type { Job } from 'bullmq';
import { PlatformConfigModule } from '../config';
import { type IntegrationCheckJob, type IntegrationDeliveryJob, type IntegrationImportJob, JOBS, JobHandlerRegistry, QUEUES } from '../jobs';
import { AutomationsService } from './automations.service';
import { HubSpotBackfillService } from './hubspot-backfill.service';
import { HubSpotConnectionService } from './hubspot-connection.service';
import { HubSpotDeliverySender } from './hubspot-delivery';
import { HubSpotImportService } from './hubspot-import.service';
import { HubSpotConfig } from './hubspot.config';
import { HubSpotGateway } from './hubspot.gateway';
import { IntegrationAlertsService } from './integration-alerts.service';
import { IntegrationDeliveryService } from './integration-delivery.service';
import { AutomationsController, HubSpotCallbackController, IntegrationsController } from './integrations.controller';
import { ZohoImportService } from './zoho-import.service';
import { ZohoConnectionService } from './zoho-connection.service';
import { ZohoDeliverySender } from './zoho-delivery';
import { ZohoConfig } from './zoho.config';
import { ZohoCallbackController, ZohoController } from './zoho.controller';
import { ZohoGateway } from './zoho.gateway';

/**
 * The integrations catalogue, its switches, the HubSpot connection, the sending of lead
 * events over it and the bringing in of a HubSpot list's contacts as leads (ADR 0055), and the Zoho CRM connection with the sending of lead events to its Leads module. Only `HubSpotGateway` talks to HubSpot and only `ZohoGateway` to Zoho. Imports `config` (and
 * the global `crypto`, `redis`, `jobs` and `alerts`); only `scheduled` imports it, for the outbox tick.
 */
@Module({
  imports: [PlatformConfigModule],
  controllers: [AutomationsController, IntegrationsController, HubSpotCallbackController, ZohoController, ZohoCallbackController],
  // A factory: the constructor's `env` parameter is for tests, not for the injector.
  providers: [{ provide: HubSpotConfig, useFactory: () => new HubSpotConfig() }, HubSpotGateway, HubSpotConnectionService, AutomationsService, HubSpotDeliverySender, IntegrationDeliveryService, HubSpotBackfillService, HubSpotImportService, IntegrationAlertsService, { provide: ZohoConfig, useFactory: () => new ZohoConfig() }, ZohoGateway, ZohoConnectionService, ZohoDeliverySender, ZohoImportService],
  exports: [ZohoConnectionService, HubSpotConnectionService, IntegrationDeliveryService, IntegrationAlertsService, HubSpotImportService, ZohoImportService],
})
export class IntegrationsModule implements OnModuleInit {
  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly deliveries: IntegrationDeliveryService,
    private readonly connections: HubSpotConnectionService,
    private readonly imports: HubSpotImportService,
    private readonly zoho: ZohoConnectionService,
    private readonly zohoImports: ZohoImportService,
  ) {}

  onModuleInit(): void {
    this.registry.register<IntegrationDeliveryJob>(QUEUES.integrations, JOBS.integrationDelivery, (job: Job<IntegrationDeliveryJob>) =>
      this.deliveries.sendForLead(job.data.tenantId, job.data.leadId),
    );
    this.registry.register<IntegrationCheckJob>(QUEUES.integrations, JOBS.integrationCheck, async (job: Job<IntegrationCheckJob>) => ({
      outcome: await (job.data.provider === 'zoho' ? this.zoho.verify(job.data.tenantId) : this.connections.verify(job.data.tenantId)),
    }));
    // The queue's last try closes the run as failed instead of throwing: nothing would ever close it otherwise.
    this.registry.register<IntegrationImportJob>(QUEUES.integrations, JOBS.integrationImport, async (job: Job<IntegrationImportJob>) => ({
      outcome: await (job.data.provider === 'zoho' ? this.zohoImports : this.imports).run(job.data.tenantId, job.data.importId, job.attemptsMade + 1 >= (job.opts.attempts ?? 1)),
    }));
  }
}

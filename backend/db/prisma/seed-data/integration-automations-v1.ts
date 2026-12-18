import type { CatalogueAutomation } from '@portal/schemas';

/** The first integrations catalogue. Each id is created once and then left to staff. */
export const INTEGRATION_AUTOMATIONS_V1: CatalogueAutomation[] = [
  {
    id: 'lead_created_hubspot_contact',
    name: 'New lead to HubSpot contact',
    description: 'When a lead is created, add them to HubSpot as a contact.',
    event: 'lead.created',
    app_name: 'HubSpot',
    position: 10,
  },
  {
    id: 'lead_created_zoho_lead',
    name: 'New lead to Zoho CRM lead',
    description: 'When a lead is created, add them to Zoho CRM as a lead.',
    event: 'lead.created',
    // In lower case this is the connection's provider (`zoho`), which is how an outbox row finds its connection.
    app_name: 'Zoho',
    position: 15,
  },
  {
    id: 'stage_changed_hubspot_update',
    name: 'Stage change to HubSpot contact',
    description: 'When a lead moves to another stage, update the matching HubSpot contact.',
    event: 'lead.stage_changed',
    app_name: 'HubSpot',
    position: 30,
  },
  {
    id: 'stage_changed_zoho_lead',
    name: 'Stage change to Zoho CRM lead',
    description: 'When a lead moves to another stage, update the matching Zoho CRM lead.',
    event: 'lead.stage_changed',
    app_name: 'Zoho',
    position: 33,
  },
  {
    id: 'dnc_changed_hubspot_contact',
    name: 'Do not call to HubSpot contact',
    description: 'When a lead is put on or taken off your do-not-call list, mark the matching HubSpot contact.',
    event: 'lead.dnc_changed',
    app_name: 'HubSpot',
    position: 35,
  },
  {
    id: 'dnc_changed_zoho_lead',
    name: 'Do not call to Zoho CRM lead',
    description: 'When a lead is put on or taken off your do-not-call list, mark the matching Zoho CRM lead.',
    event: 'lead.dnc_changed',
    app_name: 'Zoho',
    position: 37,
  },
];

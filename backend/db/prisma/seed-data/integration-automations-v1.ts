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
    id: 'lead_created_sheets_row',
    name: 'New lead to Google Sheets row',
    description: 'When a lead is created, add a row to a spreadsheet you choose.',
    event: 'lead.created',
    app_name: 'Google Sheets',
    position: 20,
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
  {
    id: 'call_completed_sheets_row',
    name: 'Completed call to Google Sheets row',
    description: 'After each call with a real caller, add a row with its summary and outcome.',
    event: 'call.completed',
    app_name: 'Google Sheets',
    position: 40,
  },
  {
    id: 'call_missed_sheets_row',
    name: 'Missed call to Google Sheets row',
    description: 'When a caller is not answered, add a row with their number and the reason.',
    event: 'call.missed',
    app_name: 'Google Sheets',
    position: 50,
  },
];

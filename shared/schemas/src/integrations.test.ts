import { describe, expect, it } from 'vitest';
import { CONNECTION_CHECK_FAILURES, automationStatusOf, catalogueAutomation, checkFailureKindOf, connectionCheckOf, deliveryFailureKindOf, hubspotContactPhones, hubspotImportBlockOf, integrationGate, startHubSpotImportRequest, HUBSPOT_SCOPES } from './integrations.js';

describe('integrationGate', () => {
  it('needs Leads for a lead event', () => {
    expect(integrationGate('lead.created', { leads: true })).toBe('ok');
    expect(integrationGate('lead.stage_changed', { integrations: true })).toBe('leads_off');
    expect(integrationGate('lead.created', undefined)).toBe('leads_off');
  });

  it('needs integrations or Leads for a call event', () => {
    expect(integrationGate('call.completed', { integrations: true })).toBe('ok');
    expect(integrationGate('call.missed', { leads: true })).toBe('ok');
    expect(integrationGate('call.completed', { leads: false, integrations: false })).toBe('integrations_off');
    expect(integrationGate('call.missed', undefined)).toBe('integrations_off');
  });
});

describe('the catalogue', () => {
  it('reads a switched-on automation as not running', () => {
    expect(automationStatusOf({ enabled: false, connection: 'active' })).toBe('off');
    expect(automationStatusOf({ enabled: true, connection: null })).toBe('not_running');
    expect(automationStatusOf({ enabled: true, connection: 'needs_reconnect', lastOutcome: 'sent' })).toBe('needs_reconnect');
    expect(automationStatusOf({ enabled: true, connection: 'active' })).toBe('running');
    expect(automationStatusOf({ enabled: true, connection: 'active', lastOutcome: 'sent' })).toBe('running');
    expect(automationStatusOf({ enabled: true, connection: 'active', lastOutcome: 'failed' })).toBe('failing');
  });

  it('refuses a row with a bad id or an unknown event', () => {
    const row = { id: 'lead_created_hubspot_contact', name: 'n', description: 'd', event: 'lead.created', app_name: 'HubSpot', position: 1 };
    expect(catalogueAutomation.safeParse(row).success).toBe(true);
    expect(catalogueAutomation.safeParse({ ...row, id: 'Bad Id' }).success).toBe(false);
    expect(catalogueAutomation.safeParse({ ...row, event: 'lead.deleted' }).success).toBe(false);
  });
});

describe('deliveryFailureKindOf', () => {
  const of = (reason: string | null, lastStatus: number | null = null, lastError: string | null = null) => deliveryFailureKindOf({ reason, lastStatus, lastError });

  it('names the causes a customer can act on', () => {
    expect(of('gave_up', 429, 'RATE_LIMIT/DAILY')).toBe('rate_limit');
    expect(of('rejected_403', 403, 'MISSING_SCOPES')).toBe('permission');
    expect(of('rejected_400', 400, 'VALIDATION_ERROR')).toBe('rejected');
    expect(of('gave_up', 503)).toBe('unreachable');
    expect(of('gave_up', null, 'timeout')).toBe('unreachable');
    expect(of('expired')).toBe('expired');
  });

  it('reads an expired row as expired whatever its last try met', () => {
    expect(of('expired', 429, 'RATE_LIMIT')).toBe('expired');
  });

  it('names nothing it cannot tell', () => {
    expect(of('gave_up', 401)).toBeNull();
    expect(of('gave_up', 409, 'CONFLICT')).toBeNull();
    expect(of(null)).toBeNull();
  });
});

describe('a connection is proved before its automations read running', () => {
  it('is proved by a date, pending while its check has failed fewer than three times, failed after', () => {
    expect(connectionCheckOf({ verifiedAt: new Date(), checkAttempts: 5 })).toBe('verified');
    expect(connectionCheckOf({ verifiedAt: null, checkAttempts: 0 })).toBe('pending');
    expect(connectionCheckOf({ verifiedAt: null, checkAttempts: CONNECTION_CHECK_FAILURES - 1 })).toBe('pending');
    expect(connectionCheckOf({ verifiedAt: null, checkAttempts: CONNECTION_CHECK_FAILURES })).toBe('failed');
  });

  it('reads checking until proved, failing when the check keeps failing, and running only once proved', () => {
    const on = { enabled: true, connection: 'active' as const };
    expect(automationStatusOf({ ...on, check: 'pending' })).toBe('checking');
    expect(automationStatusOf({ ...on, check: 'failed' })).toBe('failing');
    expect(automationStatusOf({ ...on, check: 'verified' })).toBe('running');
    expect(automationStatusOf(on)).toBe('running');
  });

  it('never reads checking while off, not connected or waiting to be reconnected, and a failed send still reads failing', () => {
    expect(automationStatusOf({ enabled: false, connection: 'active', check: 'pending' })).toBe('off');
    expect(automationStatusOf({ enabled: true, connection: null, check: 'pending' })).toBe('not_running');
    expect(automationStatusOf({ enabled: true, connection: 'needs_reconnect', check: 'pending' })).toBe('needs_reconnect');
    expect(automationStatusOf({ enabled: true, connection: 'active', check: 'pending', lastOutcome: 'failed' })).toBe('failing');
  });

  it('names why a check failed in the kinds a send uses', () => {
    expect(checkFailureKindOf({ lastStatus: 429, lastError: 'RATE_LIMIT' })).toBe('rate_limit');
    expect(checkFailureKindOf({ lastStatus: 403, lastError: null })).toBe('permission');
    expect(checkFailureKindOf({ lastStatus: 400, lastError: 'MISSING_SCOPES' })).toBe('permission');
    expect(checkFailureKindOf({ lastStatus: null, lastError: 'timeout' })).toBe('unreachable');
    expect(checkFailureKindOf({ lastStatus: 502, lastError: null })).toBe('unreachable');
    expect(checkFailureKindOf({ lastStatus: 400, lastError: 'VALIDATION_ERROR' })).toBeNull();
  });
});

describe('hubspotImportBlockOf', () => {
  it('needs a connection', () => {
    expect(hubspotImportBlockOf({ connection: null })).toBe('not_connected');
  });

  it('needs a connection that still works', () => {
    expect(hubspotImportBlockOf({ connection: { status: 'needs_reconnect', scopes: [...HUBSPOT_SCOPES] } })).toBe('needs_reconnect');
  });

  it('asks an account connected before the lists permission to connect again', () => {
    const before = HUBSPOT_SCOPES.filter((scope) => scope !== 'crm.lists.read');
    expect(hubspotImportBlockOf({ connection: { status: 'active', scopes: before } })).toBe('permission_missing');
  });

  it('lets a full grant through', () => {
    expect(hubspotImportBlockOf({ connection: { status: 'active', scopes: [...HUBSPOT_SCOPES] } })).toBeNull();
  });
});

describe('hubspotContactPhones', () => {
  it('reads the phone before the mobile and drops what is empty', () => {
    expect(hubspotContactPhones({ phone: ' +14165550101 ', mobilephone: '4165550102' })).toEqual(['+14165550101', '4165550102']);
    expect(hubspotContactPhones({ phone: '   ', mobilephone: null })).toEqual([]);
    expect(hubspotContactPhones({ mobilephone: '4165550102' })).toEqual(['4165550102']);
  });
});

describe('startHubSpotImportRequest', () => {
  it('takes a list id of digits only', () => {
    const funnel_id = '6f1b1c1e-6d0b-4d6b-9a55-0b8f2f3f1a11';
    expect(startHubSpotImportRequest.safeParse({ list_id: '42', funnel_id }).success).toBe(true);
    expect(startHubSpotImportRequest.safeParse({ list_id: '42/memberships', funnel_id }).success).toBe(false);
    expect(startHubSpotImportRequest.safeParse({ list_id: '', funnel_id }).success).toBe(false);
  });
});

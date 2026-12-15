import { describe, expect, it } from 'vitest';
import { automationStatusOf, catalogueAutomation, deliveryFailureKindOf, integrationGate } from './integrations.js';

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

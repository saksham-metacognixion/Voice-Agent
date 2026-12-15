import { describe, expect, it } from 'vitest';
import {
  appGroups,
  appKey,
  showNotYetNotice,
  showPlanNotice,
  switchBlock,
  connectionOf,
  connectionPanel,
  integrationReturn,
  rowNotice,
} from './automations-view';

const item = { id: 'lead_created_hubspot_contact', enabled: false };

describe('automations view', () => {
  it('blocks switching on without the plan, and never blocks switching off', () => {
    expect(switchBlock({ included_in_plan: false }, { enabled: false })).toBe('not_in_plan');
    expect(switchBlock({ included_in_plan: false }, { enabled: true })).toBeNull();
    expect(switchBlock({ included_in_plan: true }, { enabled: false })).toBeNull();
  });

  it('shows the plan notice only when there is something the plan withholds', () => {
    expect(showPlanNotice({ included_in_plan: false, items: [item] as never })).toBe(true);
    expect(showPlanNotice({ included_in_plan: false, items: [] })).toBe(false);
    expect(showPlanNotice({ included_in_plan: true, items: [item] as never })).toBe(false);
  });

  it('says connecting is not available until the portal has a connect flow', () => {
    expect(showNotYetNotice({ connect_available: false, items: [item] as never })).toBe(true);
    expect(showNotYetNotice({ connect_available: true, items: [item] as never })).toBe(false);
    expect(showNotYetNotice({ connect_available: false, items: [] })).toBe(false);
  });

  it('groups the catalogue by app, in catalogue order, and counts what is on', () => {
    const groups = appGroups([
      { app_name: 'HubSpot', enabled: false, id: 'a' },
      { app_name: 'Google Sheets', enabled: true, id: 'b' },
      { app_name: 'HubSpot', enabled: true, id: 'c' },
      { app_name: 'Google Sheets', enabled: true, id: 'd' },
    ]);
    expect(groups.map((g) => [g.key, g.name, g.on, g.items.map((i) => i.id)])).toEqual([
      ['hubspot', 'HubSpot', 1, ['a', 'c']],
      ['google-sheets', 'Google Sheets', 2, ['b', 'd']],
    ]);
    expect(appGroups([])).toEqual([]);
    expect(appKey('  Zoho CRM (EU) ')).toBe('zoho-crm-eu');
  });
});

describe('an app\'s connection panel', () => {
  const active = { status: 'active' as const, account_id: '1', account_name: null, account_email: null, connected_at: '2026-12-14T10:00:00.000Z', connected_by: null };

  it('offers Connect only where the environment and the pack allow it', () => {
    expect(connectionPanel({ available: true, connection: null }, { included_in_plan: true })).toBe('connect');
    expect(connectionPanel({ available: true, connection: null }, { included_in_plan: false })).toBe('not_in_plan');
    expect(connectionPanel({ available: false, connection: null }, { included_in_plan: true })).toBe('none');
    expect(connectionPanel(undefined, { included_in_plan: true })).toBe('none');
  });

  it('always shows a connection that exists, so it can be disconnected', () => {
    expect(connectionPanel({ available: false, connection: active }, { included_in_plan: false })).toBe('connected');
    expect(connectionPanel({ available: true, connection: { ...active, status: 'needs_reconnect' } }, { included_in_plan: false })).toBe('needs_reconnect');
  });

  it('finds an app\'s connection by the app\'s key', () => {
    const items = [{ provider: 'hubspot' as const }];
    expect(connectionOf(items, 'HubSpot')).toBe(items[0]);
    expect(connectionOf(items, 'Google Sheets')).toBeUndefined();
    expect(connectionOf(undefined, 'HubSpot')).toBeUndefined();
  });

  it('says what a switched-on automation is doing, and promises a start only where the app can be connected', () => {
    expect(rowNotice({ status: 'off' }, true)).toBeNull();
    expect(rowNotice({ status: 'not_running' }, true)).toBe('connect_app');
    expect(rowNotice({ status: 'not_running' }, false)).toBe('no_sends_yet');
    expect(rowNotice({ status: 'needs_reconnect' }, true)).toBe('reconnect');
    expect(rowNotice({ status: 'failing' }, true)).toBe('failing');
    expect(rowNotice({ status: 'running' }, true)).toBe('running');
  });

  it('reads only a known outcome from the address', () => {
    for (const outcome of ['connected', 'denied', 'scopes_missing', 'expired', 'failed'] as const) expect(integrationReturn(outcome)).toBe(outcome);
    for (const value of [null, '', 'CONNECTED', 'ok', '<script>']) expect(integrationReturn(value)).toBeNull();
  });
});

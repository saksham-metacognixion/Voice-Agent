import { describe, expect, it } from 'vitest';
import {
  appGroups,
  appKey,
  backfillPanel,
  showNotYetNotice,
  showPlanNotice,
  switchBlock,
  connectionOf,
  connectionPanel,
  failingCause,
  failureCause,
  failureLead,
  failuresOf,
  hasFailedSends,
  integrationReturn,
  rowNotice,
  zohoReturn,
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
    expect(rowNotice({ status: 'checking' }, true)).toBe('checking');
  });

  it('blames the check when a failing automation has no failed send', () => {
    const recent = { sent: 0, ambiguous: 0, failed: 0, pending: 0 };
    expect(failingCause({ recent })).toBe('check');
    expect(failingCause({ recent: { ...recent, failed: 1 } })).toBe('send');
  });

  it('asks for the failed sends only when an automation of the app has some', () => {
    const recent = { sent: 4, ambiguous: 0, failed: 0, pending: 2 };
    expect(hasFailedSends([{ recent }])).toBe(false);
    expect(hasFailedSends([{ recent }, { recent: { ...recent, failed: 1 } }])).toBe(true);
    expect(hasFailedSends([{ recent: { ...recent, ambiguous: 1 } }])).toBe(true);
    expect(hasFailedSends([])).toBe(false);
  });

  it('keeps the failed sends of the open app only, in the order given', () => {
    const failures = [{ automation_id: 'a', n: 1 }, { automation_id: 'z', n: 2 }, { automation_id: 'b', n: 3 }];
    expect(failuresOf(failures, [{ id: 'b' }, { id: 'a' }]).map((f) => f.n)).toEqual([1, 3]);
    expect(failuresOf(undefined, [{ id: 'a' }])).toEqual([]);
  });

  it('names a cause for every failed send', () => {
    expect(failureCause({ status: 'ambiguous', kind: null })).toBe('ambiguous');
    expect(failureCause({ status: 'failed', kind: 'rate_limit' })).toBe('rate_limit');
    expect(failureCause({ status: 'failed', kind: null })).toBe('unknown');
  });

  it('shows who a failed send was for: name, else number, else that it cannot', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(failureLead({ id, name: ' Dana Roy ', phone: '+15145550123' })).toEqual({ kind: 'name', text: 'Dana Roy' });
    expect(failureLead({ id, name: null, phone: '+15145550123' })).toEqual({ kind: 'phone', text: '+15145550123' });
    expect(failureLead({ id, name: '', phone: null })).toEqual({ kind: 'unnamed' });
    expect(failureLead(null)).toEqual({ kind: 'gone' });
  });

  it('reads only a known outcome from the address', () => {
    for (const outcome of ['connected', 'denied', 'scopes_missing', 'expired', 'failed'] as const) expect(integrationReturn(outcome)).toBe(outcome);
    for (const value of [null, '', 'CONNECTED', 'ok', '<script>']) expect(integrationReturn(value)).toBeNull();
  });

  it('reads Zoho’s outcomes too, with the account that has no CRM, which HubSpot’s return never says', () => {
    for (const outcome of ['connected', 'denied', 'scopes_missing', 'expired', 'failed', 'no_account'] as const) expect(zohoReturn(outcome)).toBe(outcome);
    for (const value of [null, '', 'NO_ACCOUNT', 'ok']) expect(zohoReturn(value)).toBeNull();
    expect(integrationReturn('no_account')).toBeNull();
  });

  it('finds Zoho’s connection from the catalogue’s app name', () => {
    const items = [{ provider: 'hubspot' as const }, { provider: 'zoho' as const }];
    expect(connectionOf(items, 'Zoho')).toBe(items[1]);
    expect(appGroups([{ app_name: 'Zoho', enabled: true }])[0]?.key).toBe('zoho');
  });
});

describe('backfillPanel', () => {
  const status = (over: Partial<Parameters<typeof backfillPanel>[0] & object>) => ({ eligible: 0, sending: 0, block: null, max: 5000, per_minute: 100, ...over });

  it('says nothing before the answer, without a connection, or with nothing to send', () => {
    expect(backfillPanel(undefined)).toEqual({ kind: 'none' });
    expect(backfillPanel(status({ eligible: 4, block: 'not_connected' }))).toEqual({ kind: 'none' });
    expect(backfillPanel(status({}))).toEqual({ kind: 'none' });
  });

  it('shows a request in progress before anything else', () => {
    expect(backfillPanel(status({ eligible: 9, sending: 40 }))).toEqual({ kind: 'sending', sending: 40 });
  });

  it('asks for the automation first, then offers the send with its time', () => {
    expect(backfillPanel(status({ eligible: 12, block: 'automation_off' }))).toEqual({ kind: 'switch_on', eligible: 12 });
    expect(backfillPanel(status({ eligible: 250 }))).toEqual({ kind: 'offer', eligible: 250, now: 250, minutes: 3, more: false });
    expect(backfillPanel(status({ eligible: 1 }))).toMatchObject({ minutes: 1 });
  });

  it('sends the first batch only when there are more than one request takes', () => {
    expect(backfillPanel(status({ eligible: 7200 }))).toEqual({ kind: 'offer', eligible: 7200, now: 5000, minutes: 50, more: true });
  });
});

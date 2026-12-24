import { describe, expect, it } from 'vitest';
import { inventoryDiff } from './number-inventory';

const row = (e164: string, status = 'active') => ({ id: `id-${e164}`, tenantId: 'ws', e164, status });

describe('inventoryDiff', () => {
  it('reports nothing when the platform and the rows agree', () => {
    const diff = inventoryDiff([{ e164: '+14165550101', nickname: 'num-a' }], [row('+14165550101')], '');
    expect(diff).toEqual({ orphans: [], missing: [], foreign: 0 });
  });

  it('a platform number no row holds is an orphan', () => {
    const diff = inventoryDiff([{ e164: '+14165550101', nickname: null }], [], '');
    expect(diff.orphans.map((n) => n.e164)).toEqual(['+14165550101']);
  });

  it('a failed or provisioning row still holds its number', () => {
    const platform = [{ e164: '+14165550101', nickname: 'num-a' }, { e164: '+14165550102', nickname: 'num-b' }];
    const diff = inventoryDiff(platform, [row('+14165550101', 'failed'), row('+14165550102', 'provisioning')], '');
    expect(diff.orphans).toEqual([]);
  });

  it('an answering row whose number the platform does not list is missing', () => {
    const diff = inventoryDiff([], [row('+14165550101'), row('+14165550102', 'paused'), row('+14165550103', 'failed'), row('+14165550104', 'releasing')], '');
    expect(diff.missing.map((r) => r.e164)).toEqual(['+14165550101', '+14165550102']);
  });

  it('outside prod, another environment’s number is counted and not reported', () => {
    const platform = [
      { e164: '+14165550101', nickname: 'staging-num-a' },
      { e164: '+14165550102', nickname: 'dev-num-b' },
      { e164: '+14165550103', nickname: null },
    ];
    const diff = inventoryDiff(platform, [], 'staging-');
    expect(diff.orphans.map((n) => n.e164)).toEqual(['+14165550101']);
    expect(diff.foreign).toBe(2);
  });
});

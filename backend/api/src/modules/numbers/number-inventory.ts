/*
 * The platform's number list against our rows (§5.3). Every number the platform holds is
 * billed to us monthly whether or not a row of ours charges rental for it, and a row that
 * says `active` for a number the platform no longer has would be charged rental for
 * nothing. Pure: the daily `number-release` tick feeds it and alerts on the answer.
 */

export interface PlatformNumber {
  e164: string;
  nickname: string | null;
}

export interface HeldRow {
  id: string;
  tenantId: string;
  e164: string;
  status: string;
}

export interface InventoryDiff {
  /** On the platform, named as this environment's, and held by no row of ours. */
  orphans: PlatformNumber[];
  /** `active` or `paused` here, and not on the platform. */
  missing: HeldRow[];
  /** On the platform under another environment's name (a shared test workspace). Counted, not reported. */
  foreign: number;
}

/** Rows in these states say a caller can reach the number, so the platform must have it. */
const ANSWERING = new Set(['active', 'paused']);

/**
 * `prefix` is what this environment puts in front of every platform name (`staging-`, or
 * nothing in prod). Local boxes and staging share one platform workspace, so outside prod a
 * number named for another environment is that environment's to account for. In prod every
 * number is ours. `rows` are the rows that hold a number: every status but `released`.
 */
export function inventoryDiff(platform: PlatformNumber[], rows: HeldRow[], prefix: string): InventoryDiff {
  const held = new Set(rows.map((r) => r.e164));
  const listed = new Set(platform.map((n) => n.e164));
  const orphans: PlatformNumber[] = [];
  let foreign = 0;
  for (const n of platform) {
    if (held.has(n.e164)) continue;
    if (prefix === '' || (n.nickname ?? '').startsWith(prefix)) orphans.push(n);
    else foreign += 1;
  }
  const missing = rows.filter((r) => ANSWERING.has(r.status) && !listed.has(r.e164));
  return { orphans, missing, foreign };
}

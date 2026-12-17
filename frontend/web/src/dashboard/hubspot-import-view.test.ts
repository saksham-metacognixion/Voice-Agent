import type { HubSpotImportRun, HubSpotImportStatus } from '@portal/schemas';
import { describe, expect, it } from 'vitest';
import { chosenWorkflowId, importPanel, importPercent, importSummary, workflowChoice, workflowStageNames } from './hubspot-import-view';

const run = (over: Partial<HubSpotImportRun> = {}): HubSpotImportRun => ({
  id: '6f1b1c1e-6d0b-4d6b-9a55-0b8f2f3f1a11',
  status: 'done',
  list: { id: '42', name: 'Spring open house', size: 200 },
  funnel: { id: '6f1b1c1e-6d0b-4d6b-9a55-0b8f2f3f1a12', name: 'New enquiries' },
  counts: { read: 200, created: 150, existing: 30, updated: 4, no_phone: 12, invalid_phone: 5, gone: 3 },
  stopped: null,
  failure: null,
  started_at: '2026-12-17T10:00:00.000Z',
  finished_at: '2026-12-17T10:02:00.000Z',
  ...over,
});

const status = (over: Partial<HubSpotImportStatus> = {}): HubSpotImportStatus => ({ block: null, run: null, room: 4000, max_leads: 5000, ...over });

const workflow = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Workflow ${id}`,
  is_default: false,
  status: 'active' as 'active' | 'archived',
  stages: [{ name: 'New' }, { name: 'Contacted' }, { name: 'Won' }, { name: 'Lost' }] as never,
  ...over,
});

describe('importPanel', () => {
  it('shows nothing before the status is read, or while the account cannot be used', () => {
    expect(importPanel(undefined)).toEqual({ kind: 'none' });
    expect(importPanel(status({ block: 'not_connected' }))).toEqual({ kind: 'none' });
    expect(importPanel(status({ block: 'needs_reconnect' }))).toEqual({ kind: 'none' });
  });

  it('asks an account connected before the lists permission to connect again', () => {
    expect(importPanel(status({ block: 'permission_missing', run: run() }))).toEqual({ kind: 'reconnect' });
  });

  it('shows a run that is going before anything else', () => {
    const going = run({ status: 'running', finished_at: null });
    expect(importPanel(status({ run: going }))).toEqual({ kind: 'running', run: going });
  });

  it('offers the import, with the last run when there was one', () => {
    expect(importPanel(status())).toEqual({ kind: 'ready', last: null, room: 4000 });
    const last = run({ status: 'failed', failure: 'unreachable' });
    expect(importPanel(status({ run: last, room: 0 }))).toEqual({ kind: 'ready', last, room: 0 });
  });
});

describe('importPercent', () => {
  it('is the share of the list read, never over 100', () => {
    expect(importPercent(run({ counts: { ...run().counts, read: 50 } }))).toBe(25);
    expect(importPercent(run({ counts: { ...run().counts, read: 260 } }))).toBe(100);
  });

  it('is unknown when HubSpot did not say how long the list is, or it is empty', () => {
    expect(importPercent(run({ list: { id: '42', name: null, size: null } }))).toBeNull();
    expect(importPercent(run({ list: { id: '42', name: null, size: 0 } }))).toBeNull();
  });
});

describe('importSummary', () => {
  it('counts the skipped contacts once, with their reasons', () => {
    expect(importSummary(run())).toEqual({ imported: 150, existing: 30, filled: 4, skipped: 20, noPhone: 12, invalidPhone: 5, gone: 3 });
  });
});

describe('workflowChoice', () => {
  it('needs a workflow to exist', () => {
    expect(workflowChoice(undefined)).toEqual({ kind: 'none' });
    expect(workflowChoice([workflow('a', { status: 'archived' })])).toEqual({ kind: 'none' });
  });

  it('uses the only active workflow without asking', () => {
    const only = workflow('a');
    const choice = workflowChoice([only, workflow('b', { status: 'archived' })]);
    expect(choice).toEqual({ kind: 'one', workflow: only });
    expect(chosenWorkflowId(choice, null)).toBe('a');
  });

  it('asks when there are several, the default first, and waits for a pick', () => {
    const choice = workflowChoice([workflow('a'), workflow('b', { is_default: true }), workflow('c')]);
    expect(choice.kind === 'choose' && choice.workflows.map((w) => w.id)).toEqual(['b', 'a', 'c']);
    expect(chosenWorkflowId(choice, null)).toBeNull();
    expect(chosenWorkflowId(choice, 'c')).toBe('c');
    expect(chosenWorkflowId(choice, 'archived-or-gone')).toBeNull();
  });
});

describe('workflowStageNames', () => {
  it('lists the stages in order', () => {
    expect(workflowStageNames(workflow('a'))).toEqual(['New', 'Contacted', 'Won', 'Lost']);
  });
});

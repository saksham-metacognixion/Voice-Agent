import type { FunnelResponse, HubSpotImportRun, HubSpotImportStatus } from '@portal/schemas';

/**
 * What the HubSpot panel shows under "Import contacts". Pure, so each state is tested without
 * rendering:
 *
 * - `none`: nothing to show (the status is not read yet, or the account is not usable and the
 *   panel above already says why).
 * - `reconnect`: the account was connected before Oraly asked to read lists.
 * - `running`: an import is going; the panel polls.
 * - `ready`: the Import button, with the last run's result when there was one.
 */
export type ImportPanel =
  | { kind: 'none' }
  | { kind: 'reconnect' }
  | { kind: 'running'; run: HubSpotImportRun }
  | { kind: 'ready'; last: HubSpotImportRun | null; room: number };

export function importPanel(status: HubSpotImportStatus | undefined): ImportPanel {
  if (!status) return { kind: 'none' };
  if (status.block === 'permission_missing') return { kind: 'reconnect' };
  if (status.block !== null) return { kind: 'none' };
  if (status.run?.status === 'running') return { kind: 'running', run: status.run };
  return { kind: 'ready', last: status.run, room: status.room };
}

/** How far a run is through its list, 0 to 100; null when HubSpot did not say how long the list is. */
export function importPercent(run: Pick<HubSpotImportRun, 'counts' | 'list'>): number | null {
  const size = run.list.size;
  if (size === null || size === 0) return null;
  return Math.min(100, Math.round((run.counts.read / size) * 100));
}

export interface ImportSummary {
  /** New leads. */
  imported: number;
  /** People who were leads already. Nothing they held was changed. */
  existing: number;
  /** Of those, the ones who had an empty name or email filled in from HubSpot. */
  filled: number;
  /** Contacts that could not become a lead, and why. */
  skipped: number;
  noPhone: number;
  invalidPhone: number;
  gone: number;
}

export function importSummary(run: Pick<HubSpotImportRun, 'counts'>): ImportSummary {
  const { created, existing, updated, no_phone: noPhone, invalid_phone: invalidPhone, gone } = run.counts;
  return { imported: created, existing, filled: Math.min(updated, existing), skipped: noPhone + invalidPhone + gone, noPhone, invalidPhone, gone };
}

type Workflow = Pick<FunnelResponse, 'id' | 'name' | 'is_default' | 'status' | 'stages'>;

/**
 * Where imported contacts go. One workflow is used without asking; several are offered, the
 * default first; none means one has to be created before anything can be imported.
 */
export type WorkflowChoice<T> = { kind: 'none' } | { kind: 'one'; workflow: T } | { kind: 'choose'; workflows: T[] };

export function workflowChoice<T extends Workflow>(funnels: readonly T[] | undefined): WorkflowChoice<T> {
  const active = (funnels ?? []).filter((f) => f.status === 'active');
  if (active.length === 0) return { kind: 'none' };
  if (active.length === 1) return { kind: 'one', workflow: active[0]! };
  return { kind: 'choose', workflows: [...active].sort((a, b) => Number(b.is_default) - Number(a.is_default)) };
}

/**
 * What a workflow's card says under its name: its stages, in order. Not the workflow's stored
 * description, which a template writes about its own use ("each one is called within
 * minutes") and which would contradict the import's "these contacts are not called".
 */
export function workflowStageNames(workflow: Pick<Workflow, 'stages'>): string[] {
  return workflow.stages.map((s) => s.name);
}

/** The workflow a start request names: the only one, else the one picked. */
export function chosenWorkflowId<T extends Workflow>(choice: WorkflowChoice<T>, picked: string | null): string | null {
  if (choice.kind === 'one') return choice.workflow.id;
  if (choice.kind === 'choose') return choice.workflows.some((w) => w.id === picked) ? picked : null;
  return null;
}

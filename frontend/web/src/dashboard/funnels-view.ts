import type { FunnelResponse, LeadLimits, StageResponse, UpdateFunnelRequest, UpdateStageRequest } from '@portal/schemas';
import { funnelFieldCount } from '@portal/schemas';

/**
 * C6 (CRM §10) as decisions: what the funnels list says about a funnel, what the builder
 * may still add under the plan, and what a Save sends. Copy lives in the catalogue under
 * `dashboard.funnels`.
 */

/** The part of a stage the editor changes: everything but its identity, type and place. */
export type StageDraft = Omit<StageResponse, 'id' | 'key' | 'type' | 'position' | 'lead_count'>;

const STAGE_FIELDS = [
  'name',
  'description',
  'agent_goal',
  'exit_criterion',
  'capture_fields',
  'must_not',
  'call_behaviour',
  'handoff_funnel_id',
  'task_template',
  'cadence_override',
  'stuck_touches',
  'stuck_days',
  'stuck_playbook',
  'time_rule',
  'sla_days',
  'alert_on_entry',
] as const satisfies ReadonlyArray<keyof StageDraft>;

export function draftOf(stage: StageResponse): StageDraft {
  const { id: _id, key: _key, type: _type, position: _position, lead_count: _count, ...rest } = stage;
  return rest;
}

/** Empty text and "nothing set" are the same value to the API. */
function same(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => (v === undefined || v === '' ? null : v);
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/** Only what changed: a field the person did not touch is never sent, so it cannot trip a plan limit it already passed. */
export function stagePatch(stage: StageResponse, draft: StageDraft): UpdateStageRequest {
  const patch: Record<string, unknown> = {};
  for (const field of STAGE_FIELDS) {
    if (same(stage[field], draft[field])) continue;
    const value = draft[field];
    patch[field] = typeof value === 'string' && field !== 'name' && field !== 'call_behaviour' && value.trim() === '' ? null : value;
  }
  return patch as UpdateStageRequest;
}

/** The funnel settings C6 edits (`PATCH /funnels/:id`). */
export type SettingsDraft = Pick<
  FunnelResponse,
  'name' | 'description' | 'entry_stage_id' | 'create_from_inbound' | 'auto_apply_threshold' | 'stuck_touches' | 'stuck_days' | 'duplicate_policy' | 'handoff_rules'
>;

const SETTINGS_FIELDS = ['name', 'description', 'entry_stage_id', 'create_from_inbound', 'auto_apply_threshold', 'stuck_touches', 'stuck_days', 'duplicate_policy', 'handoff_rules'] as const;

export function settingsOf(funnel: FunnelResponse): SettingsDraft {
  return Object.fromEntries(SETTINGS_FIELDS.map((f) => [f, funnel[f]])) as SettingsDraft;
}

export function settingsPatch(funnel: FunnelResponse, draft: SettingsDraft): UpdateFunnelRequest {
  const patch: Record<string, unknown> = {};
  for (const field of SETTINGS_FIELDS) {
    if (same(funnel[field], draft[field])) continue;
    // The API takes an entry stage or nothing: a funnel always has one.
    if (field === 'entry_stage_id' && !draft.entry_stage_id) continue;
    patch[field] = field === 'description' && !draft.description?.trim() ? null : draft[field];
  }
  return patch as UpdateFunnelRequest;
}

export const hasChanges = (patch: object): boolean => Object.keys(patch).length > 0;

/** What a stage must have before Save is offered: the API refuses an open stage without a goal or an exit criterion. */
export type StageDraftProblem = 'name' | 'agent_goal' | 'exit_criterion' | 'time_rule' | 'capture_fields';

export function stageDraftProblems(type: StageResponse['type'], draft: StageDraft): StageDraftProblem[] {
  const problems: StageDraftProblem[] = [];
  if (!draft.name.trim()) problems.push('name');
  if (type === 'open' && !draft.agent_goal?.trim()) problems.push('agent_goal');
  if (type === 'open' && !draft.exit_criterion?.trim()) problems.push('exit_criterion');
  const rule = draft.time_rule;
  if (rule && (!rule.field || (rule.action === 'task' ? !rule.task_template?.trim() : !rule.to_stage_key))) problems.push('time_rule');
  if (draft.capture_fields.some((f) => f.type === 'enum' && (f.enum?.length ?? 0) < 2)) problems.push('capture_fields');
  return problems;
}

/** Open stages in order, then Won and Lost: the order the strip draws and the API keeps. */
export function orderedStages(funnel: Pick<FunnelResponse, 'stages'>): StageResponse[] {
  return [...funnel.stages].sort((a, b) => a.position - b.position);
}

/** The open stage ids after moving one a step: what `PUT …/stages/order` takes. Null when it cannot move that way. */
export function movedOrder(openIds: readonly string[], id: string, by: -1 | 1): string[] | null {
  const from = openIds.indexOf(id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= openIds.length) return null;
  const next = [...openIds];
  next.splice(to, 0, next.splice(from, 1)[0]!);
  return next;
}

/** After a drag: `id` dropped on `overId`. Null when nothing changed. */
export function draggedOrder(openIds: readonly string[], id: string, overId: string): string[] | null {
  const from = openIds.indexOf(id);
  const to = openIds.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  const next = [...openIds];
  next.splice(to, 0, next.splice(from, 1)[0]!);
  return next;
}

export interface BuilderRoom {
  stages: { used: number; max: number; canAdd: boolean };
  fields: { used: number; max: number; canAdd: boolean };
}

/** What the plan still allows in this funnel (CRM §5.10). Won and Lost count as stages, a field two stages share counts once. */
export function builderRoom(funnel: Pick<FunnelResponse, 'stages'>, limits: LeadLimits): BuilderRoom {
  const used = funnel.stages.length;
  const fields = funnelFieldCount(funnel.stages);
  return {
    stages: { used, max: limits.max_stages_per_funnel, canAdd: used < limits.max_stages_per_funnel },
    fields: { used: fields, max: limits.max_capture_fields_per_funnel, canAdd: fields < limits.max_capture_fields_per_funnel },
  };
}

/** "Publish agent ⚠": the stages changed since the agent's shown version was written. */
export function needsRepublish(funnel: Pick<FunnelResponse, 'agent' | 'playbook_version'>): boolean {
  return funnel.agent !== null && (funnel.agent.playbook_version ?? 0) < funnel.playbook_version;
}

/**
 * Why an open stage cannot take over as Won or Lost from the screen's own knowledge. Lead
 * history is the server's to know (`STAGE_HAS_HISTORY`); what the screen can see is leads in
 * either stage now, and a current Won or Lost stage that could not stand as an ordinary one.
 */
export type SwapBlock = 'leads' | 'goal' | null;

export function swapBlock(funnel: Pick<FunnelResponse, 'stages'>, stageId: string, type: 'won' | 'lost'): SwapBlock {
  const chosen = funnel.stages.find((s) => s.id === stageId);
  const old = funnel.stages.find((s) => s.type === type);
  if (!chosen || !old) return null;
  if (chosen.lead_count > 0 || old.lead_count > 0) return 'leads';
  if (!old.agent_goal?.trim() || !old.exit_criterion?.trim()) return 'goal';
  return null;
}

/** Every capture field of the funnel once, in stage order: what a time rule can wait on. */
export function funnelFields(funnel: Pick<FunnelResponse, 'stages'>): Array<{ key: string; type: string }> {
  const seen = new Map<string, string>();
  for (const stage of orderedStages(funnel)) for (const field of stage.capture_fields) if (!seen.has(field.key)) seen.set(field.key, field.type);
  return [...seen].map(([key, type]) => ({ key, type }));
}

/** A whole number from an input, or null for an empty one; anything else keeps the old value. */
export function numberOrNull(raw: string, min: number, max: number, previous: number | null): number | null {
  if (raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return previous;
  return Math.min(max, Math.max(min, n));
}

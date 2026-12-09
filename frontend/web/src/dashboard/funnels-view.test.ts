import type { FunnelResponse, LeadLimits, StageResponse } from '@portal/schemas';
import { describe, expect, it } from 'vitest';
import { visibleNav } from '../components/shell/nav-items';
import { builderRoom, draftOf, draggedOrder, funnelFields, movedOrder, needsRepublish, numberOrNull, settingsOf, settingsPatch, stageDraftProblems, stagePatch, swapBlock } from './funnels-view';

const stage = (over: Partial<StageResponse>): StageResponse => ({
  id: 's1',
  key: 'new',
  type: 'open',
  position: 1,
  name: 'New',
  description: null,
  agent_goal: 'Reach the person.',
  exit_criterion: 'Someone answered.',
  capture_fields: [],
  must_not: null,
  call_behaviour: 'auto_call',
  handoff_funnel_id: null,
  task_template: null,
  cadence_override: null,
  stuck_touches: null,
  stuck_days: null,
  stuck_playbook: null,
  time_rule: null,
  sla_days: null,
  alert_on_entry: false,
  lead_count: 0,
  ...over,
});

const funnel = (over: Partial<FunnelResponse> = {}): FunnelResponse => ({
  id: 'f1',
  name: 'Inbound',
  description: null,
  template_id: 'inbound_lead',
  industry: null,
  funnel_type: 'inbound',
  is_default: true,
  status: 'active',
  entry_stage_id: 's1',
  create_from_inbound: true,
  auto_apply_threshold: 0.8,
  stuck_touches: 3,
  stuck_days: 7,
  handoff_rules: [],
  duplicate_policy: 'skip',
  agent_id: null,
  playbook_version: 3,
  list_count: 0,
  agent: null,
  conversion: null,
  stages: [
    stage({}),
    stage({ id: 's2', key: 'reached', name: 'Reached', position: 2, capture_fields: [{ key: 'budget', type: 'number', description: '', required_to_exit: true }] }),
    stage({ id: 'w', key: 'won', name: 'Won', type: 'won', position: 3, agent_goal: null, exit_criterion: null }),
    stage({ id: 'l', key: 'lost', name: 'Lost', type: 'lost', position: 4, agent_goal: null, exit_criterion: null }),
  ],
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  ...over,
});

const limits: LeadLimits = { max_funnels: 3, max_stages_per_funnel: 5, max_capture_fields_per_funnel: 1, max_leads: 5000, handoff_rules: true, time_rules: true };

describe('stagePatch', () => {
  it('sends only what the person changed', () => {
    const s = stage({});
    expect(stagePatch(s, draftOf(s))).toEqual({});
    expect(stagePatch(s, { ...draftOf(s), name: 'First contact', sla_days: 2 })).toEqual({ name: 'First contact', sla_days: 2 });
  });

  it('treats an emptied text as cleared, and an untouched empty one as unchanged', () => {
    const s = stage({ must_not: 'Quote a price.' });
    expect(stagePatch(s, { ...draftOf(s), must_not: '  ' })).toEqual({ must_not: null });
    expect(stagePatch(stage({}), { ...draftOf(stage({})), description: '' })).toEqual({});
  });

  it('sends the funnel a hand-off stage passes its leads to, with the behaviour or on its own', () => {
    const s = stage({});
    expect(stagePatch(s, { ...draftOf(s), call_behaviour: 'handoff', handoff_funnel_id: 'f2' })).toEqual({ call_behaviour: 'handoff', handoff_funnel_id: 'f2' });
    const handing = stage({ call_behaviour: 'handoff', handoff_funnel_id: 'f2' });
    expect(stagePatch(handing, { ...draftOf(handing), handoff_funnel_id: 'f3' })).toEqual({ handoff_funnel_id: 'f3' });
  });
});

describe('settingsPatch', () => {
  it('sends only the changed settings and never an empty entry stage', () => {
    const f = funnel();
    expect(settingsPatch(f, settingsOf(f))).toEqual({});
    expect(settingsPatch(f, { ...settingsOf(f), auto_apply_threshold: 0.9, entry_stage_id: null })).toEqual({ auto_apply_threshold: 0.9 });
    expect(settingsPatch(funnel({ description: 'Old' }), { ...settingsOf(f), description: ' ' })).toEqual({ description: null });
  });
});

describe('stageDraftProblems', () => {
  it('asks an open stage for a name, a goal and an exit criterion, and Won only for a name', () => {
    const empty = { ...draftOf(stage({})), name: ' ', agent_goal: '', exit_criterion: null };
    expect(stageDraftProblems('open', empty)).toEqual(['name', 'agent_goal', 'exit_criterion']);
    expect(stageDraftProblems('won', empty)).toEqual(['name']);
  });

  it('holds back a time rule with no task or stage, and a choice field with one choice', () => {
    const d = draftOf(stage({}));
    expect(stageDraftProblems('open', { ...d, time_rule: { field: 'visit_at', after_hours: 24, action: 'task', task_template: '' } })).toEqual(['time_rule']);
    expect(stageDraftProblems('open', { ...d, time_rule: { field: 'visit_at', after_hours: 24, action: 'move', to_stage_key: 'reached' } })).toEqual([]);
    expect(stageDraftProblems('open', { ...d, capture_fields: [{ key: 'size', type: 'enum', description: '', required_to_exit: false, enum: ['small'] }] })).toEqual(['capture_fields']);
  });
});

describe('the stage strip', () => {
  it('moves a stage one step and stops at either end', () => {
    expect(movedOrder(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(movedOrder(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
    expect(movedOrder(['a', 'b', 'c'], 'a', -1)).toBeNull();
    expect(movedOrder(['a', 'b', 'c'], 'c', 1)).toBeNull();
  });

  it('puts a dragged stage where it was dropped', () => {
    expect(draggedOrder(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'c', 'a']);
    expect(draggedOrder(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(draggedOrder(['a', 'b', 'c'], 'a', 'a')).toBeNull();
    expect(draggedOrder(['a', 'b', 'c'], 'a', 'won')).toBeNull();
  });
});

describe('builderRoom (CRM §5.10)', () => {
  it('counts Won and Lost as stages and a shared field once', () => {
    const room = builderRoom(funnel(), limits);
    expect(room.stages).toEqual({ used: 4, max: 5, canAdd: true });
    expect(room.fields).toEqual({ used: 1, max: 1, canAdd: false });
  });
});

describe('needsRepublish', () => {
  const agent = { id: 'a', name: 'Sophie', version_no: 4, published: true, playbook_version: 2 };
  it('is true only for an agent written from an older playbook', () => {
    expect(needsRepublish(funnel())).toBe(false);
    expect(needsRepublish(funnel({ agent }))).toBe(true);
    expect(needsRepublish(funnel({ agent: { ...agent, playbook_version: 3 } }))).toBe(false);
    expect(needsRepublish(funnel({ agent: { ...agent, playbook_version: null } }))).toBe(true);
  });
});

describe('swapBlock', () => {
  it('names leads in either stage first, then a Won stage that could not stand as an ordinary one', () => {
    expect(swapBlock(funnel(), 's2', 'won')).toBe('goal');
    const ready = funnel();
    ready.stages[2] = { ...ready.stages[2]!, agent_goal: 'Confirm the date.', exit_criterion: 'A date was agreed.' };
    expect(swapBlock(ready, 's2', 'won')).toBeNull();
    ready.stages[1] = { ...ready.stages[1]!, lead_count: 2 };
    expect(swapBlock(ready, 's2', 'won')).toBe('leads');
  });
});

describe('funnelFields', () => {
  it('lists each field of the funnel once', () => {
    const f = funnel();
    f.stages[0] = { ...f.stages[0]!, capture_fields: [{ key: 'budget', type: 'number', description: '', required_to_exit: false }] };
    expect(funnelFields(f)).toEqual([{ key: 'budget', type: 'number' }]);
  });
});

describe('numberOrNull', () => {
  it('reads an empty input as unset, clamps a number and keeps the old value over nonsense', () => {
    expect(numberOrNull('', 1, 20, 3)).toBeNull();
    expect(numberOrNull('50', 1, 20, 3)).toBe(20);
    expect(numberOrNull('abc', 1, 20, 3)).toBe(3);
    expect(numberOrNull('2.5', 1, 20, 3)).toBe(3);
  });
});

describe('visibleNav', () => {
  const items = [{ key: 'calls' }, { key: 'leads', flag: 'leads' }];
  it('shows an item behind a flag only once the flag is known to be on', () => {
    expect(visibleNav(items, undefined).map((i) => i.key)).toEqual(['calls']);
    expect(visibleNav(items, { leads: false }).map((i) => i.key)).toEqual(['calls']);
    expect(visibleNav(items, { leads: true }).map((i) => i.key)).toEqual(['calls', 'leads']);
  });
});

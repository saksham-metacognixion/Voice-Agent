import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LEAD_LIMITS,
  type FunnelHandoffRule,
  type LeadLimits,
  type LimitedFunnel,
  type TemplateStage,
  conversionOf,
  funnelFieldCount,
  funnelLimitProblems,
  funnelProblems,
  stageKeyFor,
  stuckBlocker,
  stuckTaskTitle,
  stuckVerdict,
  templateStage,
  updateFunnelRequest,
} from './leads.js';

const open = (key: string, over: Partial<TemplateStage> = {}): TemplateStage =>
  templateStage.parse({ key, type: 'open', name: key, agent_goal: 'Learn the need.', exit_criterion: 'The need was stated.', ...over });
const won = templateStage.parse({ key: 'won', type: 'won', name: 'Won' });
const lost = templateStage.parse({ key: 'lost', type: 'lost', name: 'Lost' });

const kinds = (stages: TemplateStage[]) => funnelProblems(stages).map((p) => p.kind);

describe('funnelProblems', () => {
  it('accepts the smallest funnel: one open stage, Won and Lost', () => {
    expect(funnelProblems([open('new'), won, lost])).toEqual([]);
  });

  it('counts stages: fewer than 3 and more than 12 are refused', () => {
    expect(kinds([won, lost])).toEqual(expect.arrayContaining(['too_few_stages', 'no_open_stage']));
    const eleven = Array.from({ length: 11 }, (_, i) => open(`s${i}`));
    expect(kinds([...eleven, won, lost])).toEqual(['too_many_stages']);
  });

  it('needs exactly one Won and one Lost, after every open stage', () => {
    expect(kinds([open('new'), open('next'), lost])).toEqual(['won_stage_count']);
    expect(kinds([open('new'), won, { ...won, key: 'won2' }, lost])).toEqual(['won_stage_count']);
    expect(kinds([open('new'), won, open('late'), lost])).toEqual(['terminal_not_last']);
  });

  it('needs a goal and an exit criterion on an open stage, and neither on Won or Lost', () => {
    const problems = funnelProblems([open('new', { agent_goal: ' ', exit_criterion: null }), won, lost]);
    expect(problems).toEqual([
      { kind: 'goal_missing', stage_key: 'new' },
      { kind: 'exit_criterion_missing', stage_key: 'new' },
    ]);
  });

  it('names the stage whose key or field key repeats', () => {
    expect(funnelProblems([open('new'), open('new'), won, lost])).toEqual([{ kind: 'duplicate_key', stage_key: 'new' }]);
    const twice = open('new', { capture_fields: [{ key: 'budget', type: 'text', description: '', required_to_exit: true }, { key: 'budget', type: 'number', description: '', required_to_exit: false }] });
    expect(funnelProblems([twice, won, lost])).toEqual([{ kind: 'duplicate_field_key', stage_key: 'new' }]);
  });
});

describe('stageKeyFor', () => {
  it('makes a key from the name and keeps it apart from the ones taken', () => {
    expect(stageKeyFor('Site visit booked', new Set())).toBe('site_visit_booked');
    expect(stageKeyFor('Site visit', new Set(['site_visit', 'site_visit_2']))).toBe('site_visit_3');
    expect(stageKeyFor('Rendez-vous confirmé', new Set())).toBe('rendez_vous_confirme');
  });

  it('falls back when the name has no Latin letters, and never starts with a digit', () => {
    expect(stageKeyFor('موعد', new Set())).toBe('stage');
    expect(stageKeyFor('2nd call', new Set())).toBe('nd_call');
  });
});

describe('schemas', () => {
  it('a choice field needs choices, and a time rule that moves needs a stage', () => {
    expect(templateStage.safeParse({ key: 'a', type: 'open', name: 'A', capture_fields: [{ key: 'size', type: 'enum' }] }).success).toBe(false);
    expect(templateStage.safeParse({ key: 'a', type: 'open', name: 'A', time_rule: { field: 'sent_date', after_hours: 72, action: 'move' } }).success).toBe(false);
  });

  it('a funnel can be made the default but not switched off as one', () => {
    expect(updateFunnelRequest.safeParse({ is_default: true }).success).toBe(true);
    expect(updateFunnelRequest.safeParse({ is_default: false }).success).toBe(false);
  });
});

const field = (key: string) => ({ key, type: 'text' as const, description: '', required_to_exit: false });
const funnel = (stages: TemplateStage[], handoff_rules: FunnelHandoffRule[] = []): LimitedFunnel => ({ stages, handoff_rules });
const starter = DEFAULT_LEAD_LIMITS.starter;
const limitKinds = (limits: LeadLimits, before: LimitedFunnel, after: LimitedFunnel) => funnelLimitProblems(limits, before, after).map((p) => p.kind);
const noShow = { field: 'appointment_time', after_hours: 2, action: 'task' as const, task_template: 'Mark showed or no-show' };
const rule: FunnelHandoffRule = { from_stage_id: '11111111-1111-4111-8111-111111111111', lost_reasons: ['not_now'], after_days: 60, to_funnel_id: '22222222-2222-4222-8222-222222222222' };

describe('DEFAULT_LEAD_LIMITS', () => {
  it('is CRM §5.10 and §11 as written', () => {
    const row = (l: LeadLimits) => [l.max_funnels, l.max_stages_per_funnel, l.max_capture_fields_per_funnel, l.max_leads, l.handoff_rules, l.time_rules];
    expect(row(DEFAULT_LEAD_LIMITS.starter)).toEqual([1, 8, 10, 500, false, false]);
    expect(row(DEFAULT_LEAD_LIMITS.growth)).toEqual([2, 10, 15, 2000, true, true]);
    expect(row(DEFAULT_LEAD_LIMITS.scale)).toEqual([5, 12, 25, 10000, true, true]);
    expect(row(DEFAULT_LEAD_LIMITS.pro)).toEqual([10, 12, 30, 50000, true, true]);
  });
});

describe('funnelFieldCount', () => {
  it('counts a field two stages share once', () => {
    const stages = [open('qualified', { capture_fields: [field('next_step'), field('location')] }), open('appointment', { capture_fields: [field('appointment_time'), field('location')] })];
    expect(funnelFieldCount(stages)).toBe(3);
  });
});

describe('funnelLimitProblems', () => {
  const eight = [...Array.from({ length: 6 }, (_, i) => open(`s${i}`)), won, lost];

  it('refuses the stage that takes a funnel past the plan, Won and Lost counted', () => {
    expect(limitKinds(starter, funnel(eight.slice(1)), funnel(eight))).toEqual([]);
    expect(limitKinds(starter, funnel(eight), funnel([open('extra'), ...eight]))).toEqual(['stages_over_plan']);
    expect(limitKinds(DEFAULT_LEAD_LIMITS.growth, funnel(eight), funnel([open('extra'), ...eight]))).toEqual([]);
  });

  it('refuses the field that takes a funnel past the plan, and not a key the funnel already has', () => {
    const ten = open('new', { capture_fields: Array.from({ length: 10 }, (_, i) => field(`f${i}`)) });
    const before = funnel([ten, open('next'), won, lost]);
    expect(limitKinds(starter, before, funnel([ten, open('next', { capture_fields: [field('f3')] }), won, lost]))).toEqual([]);
    expect(funnelLimitProblems(starter, before, funnel([ten, open('next', { capture_fields: [field('eleventh')] }), won, lost]))).toEqual([{ kind: 'fields_over_plan' }]);
  });

  it('lets a funnel already over the plan be edited and shrunk, never grown', () => {
    const big = [...Array.from({ length: 9 }, (_, i) => open(`s${i}`, { capture_fields: [field(`a${i}`), field(`b${i}`)] })), won, lost];
    const renamed = big.map((s, i) => (i === 0 ? { ...s, name: 'Renamed' } : s));
    expect(limitKinds(starter, funnel(big), funnel(renamed))).toEqual([]);
    expect(limitKinds(starter, funnel(big), funnel(big.slice(1)))).toEqual([]);
    expect(limitKinds(starter, funnel(big), funnel([open('more', { capture_fields: [field('c')] }), ...big]))).toEqual(['stages_over_plan', 'fields_over_plan']);
  });

  it('keeps a stored time rule on a plan without them, and refuses a new or changed one', () => {
    const stored = funnel([open('appointment', { time_rule: noShow }), won, lost]);
    expect(limitKinds(starter, stored, funnel([open('appointment', { time_rule: noShow, name: 'Booked' }), won, lost]))).toEqual([]);
    expect(limitKinds(starter, stored, funnel([open('appointment', { time_rule: null }), won, lost]))).toEqual([]);
    expect(funnelLimitProblems(starter, stored, funnel([open('appointment', { time_rule: { ...noShow, after_hours: 4 } }), won, lost]))).toEqual([{ kind: 'time_rule_not_in_plan', stage_key: 'appointment' }]);
    expect(limitKinds(starter, funnel([open('new'), won, lost]), funnel([open('new', { time_rule: noShow }), won, lost]))).toEqual(['time_rule_not_in_plan']);
    expect(limitKinds(DEFAULT_LEAD_LIMITS.growth, funnel([open('new'), won, lost]), funnel([open('new', { time_rule: noShow }), won, lost]))).toEqual([]);
  });

  it('refuses an automatic hand-off on a plan without them: a stage behaviour, a stuck playbook, a funnel rule', () => {
    const plain = funnel([open('new'), won, lost]);
    expect(funnelLimitProblems(starter, plain, funnel([open('new', { call_behaviour: 'handoff' }), won, lost]))).toEqual([{ kind: 'handoff_not_in_plan', stage_key: 'new' }]);
    expect(limitKinds(starter, plain, funnel([open('new', { stuck_playbook: { action: 'handoff', after_days: 30 } }), won, lost]))).toEqual(['handoff_not_in_plan']);
    expect(funnelLimitProblems(starter, plain, funnel(plain.stages as TemplateStage[], [rule]))).toEqual([{ kind: 'handoff_not_in_plan' }]);
    expect(limitKinds(starter, plain, funnel([open('new', { stuck_playbook: { action: 'task', task_template: 'Call personally' } }), won, lost]))).toEqual([]);
  });

  it('lets hand-off rules stored before a downgrade stay or be removed, whatever order their keys come in', () => {
    const second: FunnelHandoffRule = { ...rule, after_days: 90, to_stage_id: null };
    const before = funnel([open('new'), won, lost], [rule, second]);
    const reordered = { to_funnel_id: rule.to_funnel_id, after_days: 60, lost_reasons: ['not_now'], from_stage_id: rule.from_stage_id } as FunnelHandoffRule;
    expect(limitKinds(starter, before, { ...before, handoff_rules: [reordered] })).toEqual([]);
    expect(limitKinds(starter, before, { ...before, handoff_rules: [{ ...second, to_stage_id: undefined }] })).toEqual([]);
    expect(limitKinds(starter, before, { ...before, handoff_rules: [{ ...rule, after_days: 61 }] })).toEqual(['handoff_not_in_plan']);
  });
});

describe('stuckVerdict (CRM §5.7)', () => {
  const now = new Date('2026-12-07T12:00:00Z');
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
  const defaults = { stuck_touches: 2, stuck_days: 7 };
  const reached = open('reached', { capture_fields: [{ ...field('budget'), required_to_exit: true }, field('objections')] });
  const verdict = (lead: { touches_in_stage: number; entered_stage_at: Date; fields?: Record<string, { value?: unknown }> }, stage: TemplateStage = reached) =>
    stuckVerdict({ stage, funnel: defaults, lead: { fields: {}, ...lead }, now });

  it('is not stuck before either threshold', () => {
    expect(verdict({ touches_in_stage: 1, entered_stage_at: daysAgo(6.9) })).toBeNull();
  });

  it('counts whole days at the stage against the stage’s own number, else the funnel’s', () => {
    expect(verdict({ touches_in_stage: 0, entered_stage_at: daysAgo(7.5) })).toEqual({ reason: 'days', days: 7 });
    expect(verdict({ touches_in_stage: 0, entered_stage_at: daysAgo(3) }, { ...reached, stuck_days: 3 })).toEqual({ reason: 'days', days: 3 });
    expect(verdict({ touches_in_stage: 0, entered_stage_at: daysAgo(8) }, { ...reached, stuck_days: 10 })).toBeNull();
  });

  it('counts touches at the stage, and names a required field still unknown after two', () => {
    const known = { budget: { value: '25-30k' } };
    expect(verdict({ touches_in_stage: 2, entered_stage_at: daysAgo(1), fields: known })).toEqual({ reason: 'touches' });
    expect(verdict({ touches_in_stage: 2, entered_stage_at: daysAgo(1) })).toEqual({ reason: 'missing_field', field: 'budget' });
    expect(verdict({ touches_in_stage: 2, entered_stage_at: daysAgo(1), fields: { budget: { value: '' } } })).toEqual({ reason: 'missing_field', field: 'budget' });
    // Four touches allowed here, but two with the budget still unknown is already stuck.
    expect(verdict({ touches_in_stage: 2, entered_stage_at: daysAgo(1) }, { ...reached, stuck_touches: 4 })).toEqual({ reason: 'missing_field', field: 'budget' });
    expect(verdict({ touches_in_stage: 2, entered_stage_at: daysAgo(1), fields: known }, { ...reached, stuck_touches: 4 })).toBeNull();
  });

  it('never flags a lead at Won or Lost', () => {
    expect(verdict({ touches_in_stage: 9, entered_stage_at: daysAgo(90) }, won)).toBeNull();
  });

  it('names a blocker only for a missing field: days and touches invent none', () => {
    expect(stuckBlocker({ reason: 'missing_field', field: 'budget' })).toBe('missing_field:budget');
    expect(stuckBlocker({ reason: 'touches' })).toBeNull();
    expect(stuckBlocker({ reason: 'days', days: 8 })).toBeNull();
  });
});

describe('stuckTaskTitle', () => {
  const facts = { lead_name: 'Aisha Khan', stage: 'Reached', blocker: 'budget not stated' };

  it('fills the three names the spec gives and drops any other placeholder', () => {
    expect(stuckTaskTitle('Owner calls {{ lead_name }} at {{stage}}: {{blocker}} {{secret}}', facts)).toBe('Owner calls Aisha Khan at Reached: budget not stated');
  });

  it('leaves no dangling punctuation when there is no blocker to name', () => {
    expect(stuckTaskTitle('Personal call: {{lead_name}} stuck at {{stage}} - {{blocker}}', { ...facts, blocker: '' })).toBe('Personal call: Aisha Khan stuck at Reached');
  });

  it('drops the joining word with an empty blocker, and keeps it with a real one', () => {
    const template = 'Call {{lead_name}} yourself: stuck at {{stage}} on {{blocker}}';
    expect(stuckTaskTitle(template, { ...facts, blocker: '' })).toBe('Call Aisha Khan yourself: stuck at Reached');
    expect(stuckTaskTitle(template, facts)).toBe('Call Aisha Khan yourself: stuck at Reached on budget not stated');
  });

  it('has words of its own when the stage wrote none', () => {
    expect(stuckTaskTitle(null, facts)).toBe('Personal call: Aisha Khan is stuck at Reached');
  });
});

describe('conversionOf (CRM §5.9)', () => {
  it('is the share of entered leads that reached Won, with the counts beside it', () => {
    expect(conversionOf(45, 5)).toEqual({ window_days: 30, entered: 45, won: 5, pct: 11 });
  });

  it('is null, not 0 %, when no lead entered', () => {
    expect(conversionOf(0, 0)).toBeNull();
  });

  it('never reads above 100 %', () => {
    expect(conversionOf(2, 3)?.pct).toBe(100);
  });
});

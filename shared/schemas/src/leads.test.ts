import { describe, expect, it } from 'vitest';
import { type TemplateStage, funnelProblems, stageKeyFor, templateStage, updateFunnelRequest } from './leads.js';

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

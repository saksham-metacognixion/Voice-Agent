import { describe, expect, it } from 'vitest';
import { type PlaybookStage, stagePlaybook } from './stage-playbook';

const stage = (over: Partial<PlaybookStage>): PlaybookStage => ({ key: 'reached', name: 'Reached', type: 'open', capture_fields: [], ...over });

describe('stagePlaybook (CRM §8)', () => {
  it('writes each open stage in order with its goal, what to find out, its fields and its must-not', () => {
    const text = stagePlaybook('Quote funnel', [
      stage({ key: 'new', name: 'New', agent_goal: 'Reach the person.', exit_criterion: 'Someone answered.' }),
      stage({
        agent_goal: 'Learn the budget.',
        exit_criterion: 'A budget was stated.',
        must_not: 'Quote a price.',
        capture_fields: [
          { key: 'budget', type: 'number', description: 'In dollars.', required_to_exit: true },
          { key: 'timeline', type: 'enum', description: '', required_to_exit: false, enum: ['now', 'later'] },
        ],
      }),
    ]);
    expect(text.indexOf('### 1. New (new)')).toBeLessThan(text.indexOf('### 2. Reached (reached)'));
    expect(text).toContain('Goal: Learn the budget.');
    expect(text).toContain('What to find out: A budget was stated.');
    expect(text).toContain('- budget (number): In dollars. Needed before the lead can move on.');
    expect(text).toContain('- timeline (one of: now, later)');
    expect(text).toContain('Never: Quote a price.');
    expect(text).toContain('"Quote funnel"');
  });

  it('leaves Won and Lost out and writes no empty line for a part a stage does not have', () => {
    const text = stagePlaybook('F', [stage({ agent_goal: 'Say hello.' }), stage({ key: 'won', name: 'Won', type: 'won' }), stage({ key: 'lost', name: 'Lost', type: 'lost' })]);
    expect(text).not.toContain('Won');
    expect(text).not.toContain('Lost');
    expect(text).not.toContain('Never:');
    expect(text).not.toContain('Details to capture');
    expect(text).not.toContain('What to find out');
  });
});

import { describe, expect, it } from 'vitest';
import type { FunnelHandoffRule } from './leads.js';
import { dueHandoffRule, fieldInstant, ruleTaskTitle, timeRuleDue } from './lead-rules.js';

const TORONTO = 'America/Toronto';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

describe('fieldInstant', () => {
  it('reads a date alone as the start of that day in the workspace zone', () => {
    expect(fieldInstant('2026-12-10', TORONTO)).toBe(Date.parse('2026-12-10T05:00:00Z'));
  });
  it('reads a time without an offset as the workspace wall clock, on either side of a clock change', () => {
    expect(fieldInstant('2026-12-10T15:00', TORONTO)).toBe(Date.parse('2026-12-10T20:00:00Z'));
    expect(fieldInstant('2026-07-10 15:00:00', TORONTO)).toBe(Date.parse('2026-07-10T19:00:00Z'));
  });
  it('keeps a time that carries its own offset', () => {
    expect(fieldInstant('2026-10-10T15:00:00-04:00', TORONTO)).toBe(Date.parse('2026-10-10T19:00:00Z'));
    expect(fieldInstant('2026-10-10T15:00:00Z', TORONTO)).toBe(Date.parse('2026-10-10T15:00:00Z'));
  });
  it('never guesses: words, numbers, a date that does not exist, a zone nobody knows', () => {
    for (const value of ['Friday at 3', 'tomorrow', '', '2026-02-30', '2026-13-01', '2026-12-10T25:00', 1765000000, null, undefined, true]) {
      expect(fieldInstant(value, TORONTO), String(value)).toBeNull();
    }
    expect(fieldInstant('2026-12-10', 'Mars/Olympus')).toBeNull();
  });
});

describe('timeRuleDue', () => {
  const rule = { field: 'appointment_time', after_hours: 2 };
  it('is the field plus the hours', () => {
    expect(timeRuleDue(rule, { appointment_time: { value: '2026-12-10T15:00' } }, TORONTO)).toBe(Date.parse('2026-12-10T22:00:00Z'));
  });
  it('is null while the field is missing or holds no date', () => {
    expect(timeRuleDue(rule, {}, TORONTO)).toBeNull();
    expect(timeRuleDue(rule, { appointment_time: { value: 'next week' } }, TORONTO)).toBeNull();
  });
});

describe('dueHandoffRule', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
  const rule = (over: Partial<FunnelHandoffRule> = {}): FunnelHandoffRule => ({ from_stage_id: A, lost_reasons: [], after_days: 60, to_funnel_id: B, ...over });

  it('fits a lost lead once its days have passed, and not a day earlier', () => {
    expect(dueHandoffRule([rule()], { stage_id: A, status: 'lost', lost_reason: 'not_now', entered_stage_at: daysAgo(60) }, now)).not.toBeNull();
    expect(dueHandoffRule([rule()], { stage_id: A, status: 'lost', lost_reason: 'not_now', entered_stage_at: daysAgo(59) }, now)).toBeNull();
  });
  it('keeps to the lost reasons a rule names', () => {
    const rules = [rule({ lost_reasons: ['not_now', 'no_budget'] })];
    expect(dueHandoffRule(rules, { stage_id: A, status: 'lost', lost_reason: 'no_budget', entered_stage_at: daysAgo(90) }, now)).not.toBeNull();
    expect(dueHandoffRule(rules, { stage_id: A, status: 'lost', lost_reason: 'dnc', entered_stage_at: daysAgo(90) }, now)).toBeNull();
    expect(dueHandoffRule(rules, { stage_id: A, status: 'won', lost_reason: null, entered_stage_at: daysAgo(90) }, now)).toBeNull();
  });
  it('takes the first rule that fits', () => {
    const rules = [rule({ lost_reasons: ['no_budget'], to_funnel_id: B }), rule({ to_funnel_id: C, after_days: 0 })];
    expect(dueHandoffRule(rules, { stage_id: A, status: 'lost', lost_reason: 'not_now', entered_stage_at: daysAgo(1) }, now)?.to_funnel_id).toBe(C);
  });
  it('never fits an open or parked lead, or a lead at another stage', () => {
    expect(dueHandoffRule([rule({ after_days: 0 })], { stage_id: A, status: 'open', lost_reason: null, entered_stage_at: daysAgo(5) }, now)).toBeNull();
    expect(dueHandoffRule([rule({ after_days: 0 })], { stage_id: A, status: 'unreachable', lost_reason: null, entered_stage_at: daysAgo(5) }, now)).toBeNull();
    expect(dueHandoffRule([rule({ after_days: 0 })], { stage_id: C, status: 'lost', lost_reason: 'other', entered_stage_at: daysAgo(5) }, now)).toBeNull();
  });
});

describe('ruleTaskTitle', () => {
  it('fills the two names and drops any other placeholder', () => {
    expect(ruleTaskTitle('Mark showed or no-show: {{lead_name}} ({{stage}}) {{blocker}}', { lead_name: 'Maria Lopez', stage: 'Appointment' })).toBe('Mark showed or no-show: Maria Lopez (Appointment)');
  });
  it('has words of its own when the rule has none', () => {
    expect(ruleTaskTitle(null, { lead_name: 'Maria', stage: 'Quote sent' })).toBe('Follow up: Maria at Quote sent');
  });
});

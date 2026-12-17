import { describe, expect, it } from 'vitest';
import { type JudgeInput, type JudgedStage, type ModelCallReading, consentEvidence, judgeDecision, modelCallReading, quotedInTranscript, testDecisionRequest } from './lead-decision.js';

const field = (key: string, required = true, type: 'text' | 'bool' | 'number' | 'enum' = 'text', choices?: string[]) => ({ key, type, required_to_exit: required, enum: choices });

const STAGES: JudgedStage[] = [
  { id: 's-new', key: 'new', type: 'open', capture_fields: [] },
  { id: 's-contacted', key: 'contacted', type: 'open', capture_fields: [field('right_person', true, 'bool'), field('need')] },
  { id: 's-reached', key: 'reached', type: 'open', capture_fields: [field('budget'), field('timeline'), field('objections', false)] },
  { id: 's-qualified', key: 'qualified', type: 'open', capture_fields: [field('next_step')] },
  { id: 's-won', key: 'won', type: 'won', capture_fields: [] },
  { id: 's-lost', key: 'lost', type: 'lost', capture_fields: [] },
];

const TRANSCRIPT = [
  'Agent: Hi, is this Maria? You asked about a kitchen renovation.',
  'User: Yes, this is Maria. We want a new kitchen.',
  'User: We have about 25 to 30 thousand set aside, ideally January.',
  'Agent: Thank you. Someone will call to arrange a visit.',
].join('\n');

function reading(over: Partial<ModelCallReading['stage_decision']> = {}, rest: Partial<Omit<ModelCallReading, 'stage_decision'>> = {}): ModelCallReading {
  return modelCallReading.parse({
    attempt_outcome: 'reached',
    summary: 'Maria wants a new kitchen.',
    sentiment: 'positive',
    field_updates: [],
    objections: [],
    dnc_requested: false,
    stage_decision: { decision: 'stay', to_stage: '', confidence: 0.9, evidence: ['We have about 25 to 30 thousand set aside'], reason: 'Budget stated.', lost_reason: '', stuck_blocker: '', ...over },
    ...rest,
  });
}

const update = (key: string, value: string, confidence = 0.9, evidence = 'We want a new kitchen') => ({ key, value, confidence, evidence });

function judge(current: string, r: ModelCallReading, over: Partial<JudgeInput> = {}) {
  return judgeDecision({ stages: STAGES, current_stage_id: current, threshold: 0.8, known_fields: {}, reading: r, transcript: TRANSCRIPT, ...over });
}

const kinds = (j: ReturnType<typeof judge>) => j.decision.adjustments.map((a) => a.kind);

describe('modelCallReading', () => {
  it('keeps what is usable and empties the rest, one value at a time', () => {
    const parsed = modelCallReading.parse({
      attempt_outcome: 'picked_up',
      summary: 42,
      sentiment: 'positive',
      field_updates: [update('budget', '25-30k'), 'not an update', { key: 'need' }],
      objections: ['price', 7, ''],
      dnc_requested: 'yes',
      stage_decision: { decision: 'promote', to_stage: 'qualified', confidence: 1.7, evidence: 'one string', reason: null },
    });
    expect(parsed).toMatchObject({ attempt_outcome: 'failed', summary: '', sentiment: 'positive', objections: ['price'], dnc_requested: false });
    expect(parsed.field_updates.map((u) => u.key)).toEqual(['budget', 'need']);
    expect(parsed.stage_decision).toMatchObject({ decision: 'stay', to_stage: 'qualified', confidence: 1, evidence: [], reason: '', lost_reason: '' });
  });

  it('refuses an answer with no stage decision at all', () => {
    expect(modelCallReading.safeParse({ summary: 'x' }).success).toBe(false);
  });
});

describe('quotedInTranscript', () => {
  it('compares words, not punctuation or case, and wants more than one word', () => {
    expect(quotedInTranscript('we have about 25 to 30 thousand, set aside', TRANSCRIPT)).toBe(true);
    expect(quotedInTranscript('ideally January', TRANSCRIPT)).toBe(true);
    expect(quotedInTranscript('we have about 40 thousand set aside', TRANSCRIPT)).toBe(false);
    expect(quotedInTranscript('Yes', TRANSCRIPT)).toBe(false);
  });

  it('does not take the agent’s own line as what the lead said', () => {
    expect(quotedInTranscript('Someone will call to arrange a visit', TRANSCRIPT)).toBe(false);
    expect(quotedInTranscript('You asked about a kitchen renovation', TRANSCRIPT)).toBe(false);
    // No speaker labels: nothing tells the two apart, so the whole text is read.
    expect(quotedInTranscript('Someone will call to arrange a visit', 'Hi Maria.\nSomeone will call to arrange a visit.')).toBe(true);
  });

  it('does not join two turns, or match inside a word', () => {
    expect(quotedInTranscript('a new kitchen We have about 25', TRANSCRIPT)).toBe(false);
    expect(quotedInTranscript('have about 25 to 30 thou', TRANSCRIPT)).toBe(false);
  });

  it('does not count a fragment that follows a negation', () => {
    expect(quotedInTranscript('want to go ahead', 'Agent: Shall we book it?\nUser: I don’t want to go ahead.')).toBe(false);
    expect(quotedInTranscript('ready to sign', 'User: We are not ready to sign.')).toBe(false);
    expect(quotedInTranscript('want to go ahead', 'User: I don’t know. Actually yes, I want to go ahead.')).toBe(true);
  });
});

describe('judgeDecision', () => {
  it('applies an advance when the stage’s required fields are known and the confidence is at the threshold', () => {
    const j = judge('s-reached', reading({ decision: 'advance', to_stage: 'qualified', confidence: 0.8 }, { field_updates: [update('budget', '25-30k', 0.92, 'about 25 to 30 thousand'), update('timeline', 'January', 0.9, 'ideally January')] }));
    expect(j.decision).toMatchObject({ outcome: 'apply', decision: 'advance', to_stage_id: 's-qualified', skipped_stage_ids: [] });
    expect(j.decision.adjustments).toEqual([]);
    expect(j.field_updates).toEqual([
      { key: 'budget', value: '25-30k', confidence: 0.92, evidence: 'about 25 to 30 thousand', confirmed: true },
      { key: 'timeline', value: 'January', confidence: 0.9, evidence: 'ideally January', confirmed: true },
    ]);
  });

  it('counts what the card already holds', () => {
    const j = judge('s-reached', reading({ decision: 'advance', to_stage: 'qualified' }), { known_fields: { budget: { value: '30k' }, timeline: { value: 'January' } } });
    expect(j.decision).toMatchObject({ outcome: 'apply', to_stage_id: 's-qualified' });
  });

  it('keeps the lead where it is when a required field of its stage is still unknown', () => {
    const j = judge('s-reached', reading({ decision: 'advance', to_stage: 'qualified' }, { field_updates: [update('budget', '25-30k')] }));
    expect(j.decision).toMatchObject({ outcome: 'nothing', decision: 'stay', to_stage_id: null });
    expect(j.decision.adjustments).toEqual([{ kind: 'missing_required_fields', stage_id: 's-reached', fields: ['timeline'] }]);
    expect(j.field_updates).toHaveLength(1);
  });

  it('does not let a value with a made-up quote open the stage’s exit', () => {
    const updates = [update('budget', '25-30k', 0.95, 'about 25 to 30 thousand'), update('timeline', 'March', 0.95, 'we need it done by March')];
    const j = judge('s-reached', reading({ decision: 'advance', to_stage: 'qualified' }, { field_updates: updates }));
    expect(j.decision).toMatchObject({ outcome: 'nothing', decision: 'stay' });
    expect(j.decision.adjustments).toEqual([{ kind: 'missing_required_fields', stage_id: 's-reached', fields: ['timeline'] }]);
    expect(j.field_updates.find((u) => u.key === 'timeline')).toMatchObject({ confirmed: false });
  });

  it('counts a quoted value the model was unsure of as present', () => {
    const updates = [update('budget', '25-30k', 0.4, 'about 25 to 30 thousand'), update('timeline', 'January', 0.4, 'ideally January')];
    const j = judge('s-reached', reading({ decision: 'advance', to_stage: 'qualified' }, { field_updates: updates }));
    expect(j.decision).toMatchObject({ outcome: 'apply', to_stage_id: 's-qualified' });
    expect(j.field_updates.every((u) => !u.confirmed)).toBe(true);
  });

  it('sends a confident-sounding move below the threshold to review', () => {
    const j = judge('s-new', reading({ decision: 'advance', to_stage: 'contacted', confidence: 0.79 }));
    expect(j.decision).toMatchObject({ outcome: 'review', decision: 'advance', to_stage_id: 's-contacted' });
    expect(kinds(j)).toEqual(['below_threshold']);
  });

  it('skips stages only as far as their required fields are evidenced', () => {
    const updates = [update('right_person', 'yes', 0.95, 'Yes, this is Maria'), update('need', 'A new kitchen')];
    const stopped = judge('s-new', reading({ decision: 'advance', to_stage: 'qualified' }, { field_updates: updates }));
    expect(stopped.decision).toMatchObject({ outcome: 'apply', decision: 'advance', to_stage_id: 's-reached', skipped_stage_ids: ['s-contacted'] });
    expect(stopped.decision.adjustments).toEqual([{ kind: 'skip_stopped', stage_id: 's-reached', fields: ['budget', 'timeline'] }]);

    const whole = judge('s-new', reading({ decision: 'advance', to_stage: 'qualified' }, { field_updates: [...updates, update('budget', '25-30k'), update('timeline', 'January')] }));
    expect(whole.decision).toMatchObject({ outcome: 'apply', to_stage_id: 's-qualified', skipped_stage_ids: ['s-contacted', 's-reached'] });
    expect(whole.decision.adjustments).toEqual([]);
  });

  it('never applies Won by itself, however sure the model is', () => {
    const j = judge('s-qualified', reading({ decision: 'advance', to_stage: 'won', confidence: 0.99 }, { field_updates: [update('next_step', 'Site visit')] }));
    expect(j.decision).toMatchObject({ outcome: 'review', decision: 'won', to_stage_id: 's-won' });
    expect(kinds(j)).toEqual(['won_to_review']);
  });

  it('never applies a move back by itself', () => {
    const j = judge('s-qualified', reading({ decision: 'regress', to_stage: 'reached', confidence: 0.95 }));
    expect(j.decision).toMatchObject({ outcome: 'review', decision: 'regress', to_stage_id: 's-reached' });
    expect(kinds(j)).toEqual(['regress_to_review']);
  });

  it('treats a stage that is not in the funnel, or lies the wrong way, as no move', () => {
    for (const r of [reading({ decision: 'advance', to_stage: 'negotiation' }), reading({ decision: 'advance', to_stage: 'new' }), reading({ decision: 'advance', to_stage: 'lost' }), reading({ decision: 'regress', to_stage: 'qualified' }), reading({ decision: 'advance', to_stage: '' })]) {
      const j = judge('s-contacted', r);
      expect(j.decision).toMatchObject({ outcome: 'nothing', decision: 'stay', to_stage_id: null });
      expect(kinds(j)).toEqual(['unknown_stage']);
    }
  });

  it('applies a lost with a reason, and holds one without for a person', () => {
    const withReason = judge('s-contacted', reading({ decision: 'lost', lost_reason: 'no_budget' }));
    expect(withReason.decision).toMatchObject({ outcome: 'apply', decision: 'lost', to_stage_id: 's-lost', lost_reason: 'no_budget' });
    const without = judge('s-contacted', reading({ decision: 'lost', lost_reason: 'went quiet' }));
    expect(without.decision).toMatchObject({ outcome: 'review', decision: 'lost', lost_reason: null });
    expect(kinds(without)).toEqual(['lost_reason_missing']);
  });

  it('a do-not-call request overrides whatever else the model decided', () => {
    const j = judge('s-reached', reading({ decision: 'advance', to_stage: 'qualified', confidence: 0.3, evidence: [] }, { dnc_requested: true }));
    expect(j.decision).toMatchObject({ outcome: 'apply', decision: 'lost', to_stage_id: 's-lost', lost_reason: 'dnc' });
    expect(kinds(j)).toEqual(['dnc_requested']);
  });

  it('decides nothing and writes no field from a call nobody answered', () => {
    for (const outcome of ['no_answer', 'busy', 'voicemail', 'failed'] as const) {
      const j = judge('s-new', reading({ decision: 'advance', to_stage: 'contacted' }, { attempt_outcome: outcome, field_updates: [update('need', 'A kitchen')] }));
      expect(j.decision).toMatchObject({ outcome: 'nothing', decision: 'stay' });
      expect(kinds(j)).toEqual(['not_reached']);
      expect(j.field_updates).toEqual([]);
    }
  });

  it('drops a quote that is not in the transcript, and with none left a person looks', () => {
    const some = judge('s-new', reading({ decision: 'advance', to_stage: 'contacted', evidence: ['We want a new kitchen', 'our budget is unlimited'] }));
    expect(some.decision).toMatchObject({ outcome: 'apply', evidence: ['We want a new kitchen'] });
    expect(kinds(some)).toEqual(['evidence_not_in_transcript']);
    const none = judge('s-new', reading({ decision: 'advance', to_stage: 'contacted', evidence: ['our budget is unlimited'] }));
    expect(none.decision).toMatchObject({ outcome: 'review', evidence: [] });
    expect(kinds(none)).toEqual(['evidence_not_in_transcript', 'no_evidence']);
  });

  it('keeps only the funnel’s own fields, in their own type, and marks a weak one unconfirmed', () => {
    const j = judge(
      's-contacted',
      reading({}, { field_updates: [update('right_person', 'Yes', 0.95, 'Yes, this is Maria'), update('right_person', 'no'), update('favourite_colour', 'blue'), update('need', 'A new kitchen', 0.5), update('budget', '30k', 0.9, 'a quote nobody said')] }),
    );
    expect(j.field_updates).toEqual([
      { key: 'right_person', value: true, confidence: 0.95, evidence: 'Yes, this is Maria', confirmed: true },
      { key: 'need', value: 'A new kitchen', confidence: 0.5, evidence: 'We want a new kitchen', confirmed: false },
      { key: 'budget', value: '30k', confidence: 0.9, evidence: 'a quote nobody said', confirmed: false },
    ]);
    expect(j.decision.adjustments).toEqual([{ kind: 'unknown_field', stage_id: null, fields: ['favourite_colour'] }]);
  });

  it('a stuck decision names a blocker only when it is a field of the funnel', () => {
    expect(judge('s-reached', reading({ decision: 'stuck', stuck_blocker: 'budget' })).decision).toMatchObject({ outcome: 'apply', decision: 'stuck', stuck_blocker: 'budget', to_stage_id: null });
    expect(judge('s-reached', reading({ decision: 'stuck', stuck_blocker: 'spouse' })).decision.stuck_blocker).toBeNull();
  });
});

describe('testDecisionRequest', () => {
  it('wants a transcript of a sensible length', () => {
    const stage_id = '0b0e7c1e-6f0a-4c50-9a35-0d6f6c5f3a10';
    expect(testDecisionRequest.safeParse({ transcript: 'hi', stage_id }).success).toBe(false);
    expect(testDecisionRequest.safeParse({ transcript: 'x'.repeat(30_001), stage_id }).success).toBe(false);
    expect(testDecisionRequest.safeParse({ transcript: TRANSCRIPT, stage_id }).success).toBe(true);
  });
});

describe('consentEvidence: what counts as the caller agreeing to be called (ADR 0053 §18)', () => {
  const Q = 'May we call you back about your quote next week?';
  const talk = (reply: string, question = Q) => `Agent: Hello, how can I help?\nUser: I need a quote.\nAgent: ${question}\nUser: ${reply}`;
  const reading = (agent_question: string, caller_reply: string, dnc_requested = false) => ({ consent: { agent_question, caller_reply }, dnc_requested });

  it('keeps the transcript’s own turns, whole, for a reply straight after the agent’s question', () => {
    expect(consentEvidence(reading('call you back about your quote', 'Yes'), talk('Yes, please do.'))).toEqual({ agent_question: Q, caller_words: 'Yes, please do.' });
  });

  it('nothing when the model’s reply is empty, or only the question is given', () => {
    expect(consentEvidence(reading(Q, ''), talk('Yes.'))).toBeNull();
    expect(consentEvidence(reading('', ''), talk('Yes.'))).toBeNull();
  });

  it('a reply the caller never said, or that only the agent said, is nothing', () => {
    expect(consentEvidence(reading(Q, 'you can call me any time'), talk('I would rather not.'))).toBeNull();
    expect(consentEvidence(reading('', 'call you back about your quote next week'), talk('No thanks.'))).toBeNull();
  });

  it('a bare yes counts only as the answer to the quoted question, which must be the agent’s and a question', () => {
    expect(consentEvidence(reading('', 'Yes'), talk('Yes.'))).toBeNull();
    expect(consentEvidence(reading('how can I help', 'Yes'), talk('Yes.'))).toBeNull();
    expect(consentEvidence(reading('We will call you back next week', 'Yes'), talk('Yes.', 'We will call you back next week.'))).toBeNull();
    expect(consentEvidence(reading('Is this a good number', 'Yes'), `Agent: Is this a good number?\nUser: Yes.\nAgent: ${Q}\nUser: Let me think about it.`)).toEqual({ agent_question: 'Is this a good number?', caller_words: 'Yes.' });
  });

  it('consent offered unasked needs a sentence of its own', () => {
    const said = 'Agent: Anything else?\nUser: You can call me back on this number any time.';
    expect(consentEvidence(reading('', 'You can call me back on this number'), said)).toEqual({ agent_question: null, caller_words: 'You can call me back on this number any time.' });
    expect(consentEvidence(reading('', 'call me'), said)).toBeNull();
  });

  it('a reply that follows a negation is the opposite of consent', () => {
    expect(consentEvidence(reading(Q, 'want you to call me'), talk('I do not want you to call me.'))).toBeNull();
  });

  it('a do-not-call request on the same call, or a transcript with no speaker labels, is nothing', () => {
    expect(consentEvidence(reading(Q, 'Yes', true), talk('Yes, please do.'))).toBeNull();
    expect(consentEvidence(reading(Q, 'Yes please do'), `${Q} Yes please do`)).toBeNull();
  });

  it('modelCallReading empties a missing or malformed consent instead of failing the reading', () => {
    const base = { attempt_outcome: 'reached', summary: '', sentiment: 'neutral', field_updates: [], objections: [], dnc_requested: false, stage_decision: {} };
    expect(modelCallReading.parse(base).consent).toEqual({ agent_question: '', caller_reply: '' });
    expect(modelCallReading.parse({ ...base, consent: 'yes' }).consent).toEqual({ agent_question: '', caller_reply: '' });
    expect(modelCallReading.parse({ ...base, consent: { caller_reply: 7 } }).consent).toEqual({ agent_question: '', caller_reply: '' });
  });
});

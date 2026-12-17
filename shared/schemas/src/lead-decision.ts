import { z } from 'zod';
import { uuid } from './common.js';
import { type CaptureField, type LostReason, type StageType, lostReason } from './leads.js';

/*
 * Leads (CRM §5.5, §5.6, Appendix C; ADR 0053 §13): what the model says about a finished
 * call, and what code makes of it. The model suggests; `judgeDecision` decides, and nothing
 * the model returns reaches a lead without passing it.
 */

export const TEST_TRANSCRIPT_MAX = 30_000;
export const TEST_TRANSCRIPT_MIN = 20;

export const callOutcome = z.enum(['reached', 'no_answer', 'busy', 'voicemail', 'failed', 'wrong_number']);
export type CallOutcome = z.infer<typeof callOutcome>;

export const callSentiment = z.enum(['positive', 'neutral', 'negative']);
export const modelDecision = z.enum(['advance', 'stay', 'stuck', 'lost', 'regress']);
export type ModelDecision = z.infer<typeof modelDecision>;

const clip = (max: number) =>
  z.preprocess((value) => (typeof value === 'string' ? value.trim().slice(0, max) : ''), z.string());
const confidence = z.preprocess((value) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0), z.number());
const stringList = (max: number, each: number) =>
  z.preprocess((value) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').slice(0, max) : []), z.array(clip(each)));

const modelFieldUpdate = z.object({ key: clip(40), value: clip(500), confidence, evidence: clip(400) });

const modelStageDecision = z.object({
  decision: modelDecision.catch('stay'),
  /** A stage key of the funnel; empty when the lead stays. */
  to_stage: clip(40),
  confidence,
  evidence: stringList(6, 400),
  reason: clip(300),
  /** Empty unless the decision is `lost`. */
  lost_reason: clip(40),
  /** A capture-field key the lead is stuck on; empty when there is none. */
  stuck_blocker: clip(40),
});

/**
 * The gate for the model's answer. Every part is repaired or emptied on its own, so one bad
 * value costs that value and never the reading. Every field is required of the model and an
 * empty one means "nothing": optional properties are what made the structured-output
 * endpoint refuse a schema as too complex (ADR 0047).
 */
/** Both empty when the caller agreed to nothing. `agent_question` alone is never consent. */
const modelConsent = z.preprocess(
  (value) => (value && typeof value === 'object' ? value : {}),
  z.object({ agent_question: clip(400), caller_reply: clip(400) }),
);

export const modelCallReading = z.object({
  /** An outcome that is not one of ours decides nothing: `failed` is among the not-reached ones. */
  attempt_outcome: callOutcome.catch('failed'),
  summary: clip(600),
  sentiment: callSentiment.catch('neutral'),
  field_updates: z.preprocess(
    (value) => (Array.isArray(value) ? value.filter((v) => modelFieldUpdate.safeParse(v).success).slice(0, 40) : []),
    z.array(modelFieldUpdate),
  ),
  objections: stringList(10, 200),
  dnc_requested: z.preprocess((value) => value === true, z.boolean()),
  /** Where the caller agreed to be called by the business. A suggestion for a person, never a grant. */
  consent: modelConsent,
  stage_decision: modelStageDecision,
});
export type ModelCallReading = z.infer<typeof modelCallReading>;

/** What a decision turned into once code had looked at it. `won` is never the model's word: it is an advance to the Won stage. */
export const judgedDecision = z.enum(['advance', 'won', 'stay', 'stuck', 'lost', 'regress']);
export type JudgedDecision = z.infer<typeof judgedDecision>;

/** `apply` = it would be done without a person; `review` = it would wait in the review queue; `nothing` = the lead stays as it is. */
export const decisionOutcome = z.enum(['apply', 'review', 'nothing']);
export type DecisionOutcome = z.infer<typeof decisionOutcome>;

export const decisionAdjustmentKind = z.enum([
  'not_reached',
  'dnc_requested',
  'unknown_stage',
  'missing_required_fields',
  'skip_stopped',
  'lost_reason_missing',
  'regress_to_review',
  'won_to_review',
  'evidence_not_in_transcript',
  'no_evidence',
  'below_threshold',
  'unknown_field',
]);
export type DecisionAdjustmentKind = z.infer<typeof decisionAdjustmentKind>;

/** One thing code changed or held back, as a kind: the caller words it. */
export const decisionAdjustment = z.object({
  kind: decisionAdjustmentKind,
  stage_id: uuid.nullable(),
  /** Capture-field keys the kind is about. */
  fields: z.array(z.string()),
});
export type DecisionAdjustment = z.infer<typeof decisionAdjustment>;

export const judgedFieldUpdate = z.object({
  key: z.string(),
  value: z.union([z.string(), z.number(), z.boolean()]),
  confidence: z.number(),
  evidence: z.string(),
  /** False = it would be written to the card marked "unconfirmed". */
  confirmed: z.boolean(),
});
export type JudgedFieldUpdate = z.infer<typeof judgedFieldUpdate>;

export const judgedStageDecision = z.object({
  outcome: decisionOutcome,
  decision: judgedDecision,
  to_stage_id: uuid.nullable(),
  skipped_stage_ids: z.array(uuid),
  lost_reason: lostReason.nullable(),
  stuck_blocker: z.string().nullable(),
  confidence: z.number(),
  evidence: z.array(z.string()),
  reason: z.string(),
  adjustments: z.array(decisionAdjustment),
});
export type JudgedStageDecision = z.infer<typeof judgedStageDecision>;

export interface JudgedStage {
  id: string;
  key: string;
  type: StageType;
  capture_fields: readonly Pick<CaptureField, 'key' | 'type' | 'required_to_exit' | 'enum'>[];
}

export interface JudgeInput {
  /** The funnel's live stages, in order. */
  stages: readonly JudgedStage[];
  current_stage_id: string;
  /** `funnels.auto_apply_threshold`. */
  threshold: number;
  /** What the card already holds. */
  known_fields: Readonly<Record<string, { value?: unknown } | undefined>>;
  reading: ModelCallReading;
  transcript: string;
}

export interface Judgement {
  decision: JudgedStageDecision;
  field_updates: JudgedFieldUpdate[];
}

const NOT_REACHED: ReadonlySet<CallOutcome> = new Set(['no_answer', 'busy', 'voicemail', 'failed']);

/** Letters and digits only, lower case, single spaces: a quote is compared as words, not as punctuation. */
function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const AGENT_LABEL = /^\s*(agent|assistant|ai|bot)\s*:/i;
const SPEAKER_LABEL = /^\s*[\p{L}][\p{L}\p{N} ._-]{0,30}:/u;

/**
 * The transcript without the agent's turns, when its lines carry speaker labels ("Agent:",
 * "User:"). A turn runs from its label to the next one. A transcript with no agent label
 * is returned whole: there is nothing to tell the two speakers apart by.
 */
export function callerWords(transcript: string): string {
  const lines = transcript.split(/\r?\n/);
  if (!lines.some((line) => AGENT_LABEL.test(line))) return transcript;
  const kept: string[] = [];
  let agentSpeaking = false;
  for (const line of lines) {
    if (AGENT_LABEL.test(line)) agentSpeaking = true;
    else if (SPEAKER_LABEL.test(line)) agentSpeaking = false;
    if (!agentSpeaking) kept.push(line.replace(SPEAKER_LABEL, ''));
  }
  // Turns are kept apart so a quote cannot be made of the end of one and the start of the next.
  return kept.join(' | ');
}

/** The word before a quote that turns it round: "not", "never", and the "t" left of "don't". */
const NEGATIONS: ReadonlySet<string> = new Set(['not', 'never', 't']);

/**
 * Whether a quote of at least two words is among the caller's words, word for word. One word
 * ("yes") proves nothing; the agent's own line is not what the lead said; and a fragment
 * that follows a negation ("want to go ahead" in "I don't want to go ahead") says the
 * opposite of what it quotes, so that occurrence does not count.
 */
export function quotedInTranscript(quote: string, transcript: string): boolean {
  const needle = plain(quote);
  if (needle.split(' ').length < 2) return false;
  // Each turn padded, so the needle is matched on whole words and never across two turns.
  const hay = callerWords(transcript).split('|').map((turn) => ` ${plain(turn)} `).join('|');
  const wanted = ` ${needle} `;
  for (let at = hay.indexOf(wanted); at !== -1; at = hay.indexOf(wanted, at + 1)) {
    const before = hay.slice(0, at).trimEnd().split(/[ |]/).at(-1) ?? '';
    if (!NEGATIONS.has(before)) return true;
  }
  return false;
}

interface Turn {
  agent: boolean;
  text: string;
}

/** The transcript as turns, in order. Null when its lines carry no agent label to tell the speakers apart by. */
function turnsOf(transcript: string): Turn[] | null {
  const lines = transcript.split(/\r?\n/);
  if (!lines.some((line) => AGENT_LABEL.test(line))) return null;
  const turns: Turn[] = [];
  for (const line of lines) {
    if (SPEAKER_LABEL.test(line)) turns.push({ agent: AGENT_LABEL.test(line), text: line.replace(SPEAKER_LABEL, '') });
    else if (turns.length) turns[turns.length - 1]!.text += ` ${line}`;
  }
  return turns;
}

export interface ConsentEvidence {
  /** The agent's turn the caller answered, whole. Null when the caller offered consent unasked. */
  agent_question: string | null;
  /** The caller's turn, whole, as transcribed. */
  caller_words: string;
}

/** A reply that is agreement only as the answer to a question. */
const BARE_YES = /^(yes|yeah|yep|yup|sure|ok|okay|oui|d accord|ouais|نعم|أجل|ايوه|أيوه|تمام)( (please|thanks|thank you|s il vous pla[iî]t|merci))?$/u;

/**
 * Whether the model's "the caller agreed to be called" is in the transcript, and what a
 * person will be shown of it (ADR 0053 §18). Pure. The model's quotes only point at turns:
 * what is kept is the transcript's own text, the whole turn, never the model's wording.
 *
 * The reply must be the caller's, word for word. A reply of several words stands on its own
 * when no question is quoted; a bare "yes" counts only as the caller's turn straight after
 * the quoted question, which must be the agent's and must be a question. No speaker labels,
 * a do-not-call request on the same call, or a reply after a negation: nothing.
 */
export function consentEvidence(reading: Pick<ModelCallReading, 'consent' | 'dnc_requested'>, transcript: string): ConsentEvidence | null {
  if (reading.dnc_requested) return null;
  const reply = plain(reading.consent.caller_reply);
  if (!reply) return null;
  const turns = turnsOf(transcript);
  if (!turns) return null;
  const question = plain(reading.consent.agent_question);
  const has = (turn: Turn, needle: string) => ` ${plain(turn.text)} `.includes(` ${needle} `);
  const negated = (turn: Turn, needle: string) => {
    const hay = ` ${plain(turn.text)} `;
    const before = hay.slice(0, hay.indexOf(` ${needle} `)).trim().split(' ').at(-1) ?? '';
    return NEGATIONS.has(before);
  };
  const bare = BARE_YES.test(reply);

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (turn.agent || !has(turn, reply) || negated(turn, reply)) continue;
    const asked = i > 0 && turns[i - 1]!.agent ? turns[i - 1]! : null;
    if (question) {
      // The quoted question must be the agent's line this turn answers, and must ask something.
      if (!asked || !has(asked, question) || !asked.text.includes('?')) continue;
      return { agent_question: asked.text.trim(), caller_words: turn.text.trim() };
    }
    if (bare || reply.split(' ').length < 4) continue;
    return { agent_question: null, caller_words: turn.text.trim() };
  }
  return null;
}

/** A model's text value as the field's own type, or undefined when it is not one. */
function typedValue(field: Pick<CaptureField, 'type' | 'enum'>, raw: string): string | number | boolean | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  switch (field.type) {
    case 'bool': {
      const word = text.toLowerCase();
      return word === 'true' || word === 'yes' ? true : word === 'false' || word === 'no' ? false : undefined;
    }
    case 'number': {
      const n = Number(text.replace(/,/g, ''));
      return Number.isFinite(n) ? n : undefined;
    }
    case 'enum': {
      const match = field.enum?.find((choice) => choice.toLowerCase() === text.toLowerCase());
      return match;
    }
    default:
      return text;
  }
}

const isKnown = (field: { value?: unknown } | undefined): boolean => field?.value !== undefined && field.value !== null && field.value !== '';

/**
 * The CRM §5.6 guard rails, applied to what the model returned (ADR 0053 §13). Pure.
 *
 * In order: an unanswered dial decides nothing; a do-not-call request overrides everything;
 * a quote that is not in the transcript is not evidence; an advance needs every
 * required-to-exit field of each stage it leaves, and stops at the first stage that lacks
 * one; a lost needs a reason; a move back, and a move to Won, always wait for a person;
 * anything else is applied only at or above the funnel's threshold with evidence left.
 */
export function judgeDecision(input: JudgeInput): Judgement {
  const { stages, reading, threshold, transcript } = input;
  const model = reading.stage_decision;
  const adjustments: DecisionAdjustment[] = [];
  const adjust = (kind: DecisionAdjustmentKind, stage_id: string | null = null, fields: string[] = []) => adjustments.push({ kind, stage_id, fields });

  const currentIndex = stages.findIndex((s) => s.id === input.current_stage_id);
  const current = stages[currentIndex];
  const base = { to_stage_id: null, skipped_stage_ids: [] as string[], lost_reason: null, stuck_blocker: null, confidence: model.confidence, evidence: [] as string[], reason: model.reason };
  if (!current || NOT_REACHED.has(reading.attempt_outcome)) {
    adjust('not_reached');
    return { decision: { ...base, outcome: 'nothing', decision: 'stay', adjustments }, field_updates: [] };
  }

  // Field updates: only the funnel's own fields, in the field's own type.
  const fieldByKey = new Map(stages.flatMap((s) => s.capture_fields.map((f) => [f.key, f] as const)));
  const field_updates: JudgedFieldUpdate[] = [];
  /** Fields whose value the caller can be shown to have said: the only ones that open a stage's exit. */
  const evidenced = new Set<string>();
  const unknownFields: string[] = [];
  for (const update of reading.field_updates) {
    const field = fieldByKey.get(update.key);
    const value = field ? typedValue(field, update.value) : undefined;
    if (!field || value === undefined) {
      unknownFields.push(update.key);
      continue;
    }
    if (field_updates.some((u) => u.key === update.key)) continue;
    const quoted = quotedInTranscript(update.evidence, transcript);
    if (quoted) evidenced.add(update.key);
    field_updates.push({ key: update.key, value, confidence: update.confidence, evidence: update.evidence, confirmed: update.confidence >= threshold && quoted });
  }
  if (unknownFields.length) adjust('unknown_field', null, [...new Set(unknownFields)]);

  const evidence = model.evidence.filter((quote) => quotedInTranscript(quote, transcript));
  if (evidence.length < model.evidence.length) adjust('evidence_not_in_transcript');

  const lostStage = stages.find((s) => s.type === 'lost') ?? null;
  const done = (decision: JudgedDecision, outcome: DecisionOutcome, over: Partial<JudgedStageDecision> = {}): Judgement => ({
    decision: { ...base, evidence, outcome, decision, adjustments, ...over },
    field_updates,
  });
  /** Applied only with evidence left and at or above the threshold; otherwise a person looks. */
  const gated = (): DecisionOutcome => {
    let outcome: DecisionOutcome = 'apply';
    if (evidence.length === 0) {
      adjust('no_evidence');
      outcome = 'review';
    }
    if (model.confidence < threshold) {
      adjust('below_threshold');
      outcome = 'review';
    }
    return outcome;
  };

  if (reading.dnc_requested) {
    adjust('dnc_requested');
    return done('lost', 'apply', { to_stage_id: lostStage?.id ?? null, lost_reason: 'dnc' });
  }

  // A low confidence is still "present" (CRM §5.6); a value whose quote the caller never said is not.
  const has = (key: string): boolean => isKnown(input.known_fields[key]) || evidenced.has(key);
  const missingAt = (stage: JudgedStage): string[] => stage.capture_fields.filter((f) => f.required_to_exit && !has(f.key)).map((f) => f.key);
  const targetIndex = model.to_stage ? stages.findIndex((s) => s.key === model.to_stage) : -1;
  const target = stages[targetIndex];

  switch (model.decision) {
    case 'stay':
      return done('stay', 'nothing');

    case 'stuck': {
      const blocker = fieldByKey.has(model.stuck_blocker) ? model.stuck_blocker : null;
      return done('stuck', gated(), { stuck_blocker: blocker });
    }

    case 'lost': {
      const reason = lostReason.safeParse(model.lost_reason);
      if (!reason.success) {
        adjust('lost_reason_missing');
        gated();
        return done('lost', 'review', { to_stage_id: lostStage?.id ?? null });
      }
      return done('lost', gated(), { to_stage_id: lostStage?.id ?? null, lost_reason: reason.data satisfies LostReason });
    }

    case 'regress': {
      if (!target || target.type !== 'open' || targetIndex >= currentIndex) {
        adjust('unknown_stage');
        return done('stay', 'nothing');
      }
      adjust('regress_to_review', target.id);
      gated();
      return done('regress', 'review', { to_stage_id: target.id });
    }

    case 'advance': {
      if (!target || target.type === 'lost' || targetIndex <= currentIndex) {
        adjust('unknown_stage');
        return done('stay', 'nothing');
      }
      // Every stage the lead would leave, the current one first, must have its required fields.
      let reach = targetIndex;
      for (let i = currentIndex; i < targetIndex; i += 1) {
        const stage = stages[i]!;
        if (stage.type !== 'open') continue;
        const missing = missingAt(stage);
        if (missing.length === 0) continue;
        if (i === currentIndex) {
          adjust('missing_required_fields', stage.id, missing);
          return done('stay', 'nothing');
        }
        adjust('skip_stopped', stage.id, missing);
        reach = i;
        break;
      }
      const reached = stages[reach]!;
      const skipped = stages.slice(currentIndex + 1, reach).map((s) => s.id);
      if (reached.type === 'won') {
        adjust('won_to_review', reached.id);
        gated();
        return done('won', 'review', { to_stage_id: reached.id, skipped_stage_ids: skipped });
      }
      return done('advance', gated(), { to_stage_id: reached.id, skipped_stage_ids: skipped });
    }
  }
}

/** CRM §10 C6 "Test with a transcript": a pasted transcript and the stage the lead would be at. */
export const testDecisionRequest = z.object({
  transcript: z.string().trim().min(TEST_TRANSCRIPT_MIN, 'Paste the transcript of a call.').max(TEST_TRANSCRIPT_MAX, 'That transcript is too long to test.'),
  stage_id: uuid,
});
export type TestDecisionRequest = z.infer<typeof testDecisionRequest>;

export const testDecisionResponse = z.object({
  attempt_outcome: callOutcome,
  summary: z.string(),
  sentiment: callSentiment,
  objections: z.array(z.string()),
  field_updates: z.array(judgedFieldUpdate),
  decision: judgedStageDecision,
  /** The funnel's threshold the decision was held to. */
  threshold: z.number(),
});
export type TestDecisionResponse = z.infer<typeof testDecisionResponse>;

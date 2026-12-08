/* eslint-disable no-console */
/**
 * Dev only: "Test with a transcript" against the real generation model (ADR 0053 §13).
 * Six fictional calls read against the seeded `inbound_lead` template, each printed with
 * the model's decision, what the guard rails made of it, the tokens and the cost.
 *
 *   pnpm --filter @portal/api verify:test-decision
 *
 * It spends money: about 2 cents a call at the 3 Nov 2026 price of `claude-sonnet-5`. It
 * stops once the run has cost BUDGET_USD. It writes nothing.
 */
import { adminDb, disconnect } from '@portal/db';
import { type StageResponse, funnelTemplate, judgeDecision } from '@portal/schemas';
import { isDevEnv } from '../src/common/env';
import { CALL_READING_SYSTEM_PROMPT, buildCallReadingPrompt } from '../src/modules/leads/call-reading';
import { AnthropicPromptProvider, isProviderError } from '../src/modules/prompting/providers';

const BUDGET_USD = 0.4;
/** USD per million tokens, `claude-sonnet-5`. Only this script's own estimate reads it. */
const PRICE = { input: 2, output: 10 };

const CALLS: Array<{ name: string; stage: string; transcript: string }> = [
  {
    name: 'budget and timeline stated',
    stage: 'reached',
    transcript: [
      'Agent: Hi Maria, this is the assistant from Northside Renovations. You asked about a kitchen. Is now a good time?',
      'User: Sure, yes.',
      'Agent: What sort of budget do you have in mind?',
      'User: We have about 25 to 30 thousand set aside.',
      'Agent: And when would you like it done?',
      'User: Ideally January, before my parents visit.',
      'Agent: Are you the one deciding on this?',
      'User: Yes, it is my house, I decide.',
      'Agent: Thank you. Someone from the team will be in touch about a visit.',
    ].join('\n'),
  },
  {
    name: 'everything on the first call',
    stage: 'new',
    transcript: [
      'Agent: Hi, is this Daniel Okafor? You sent an enquiry to Northside Renovations.',
      'User: Yes, that is me. I want my bathroom redone.',
      'Agent: What budget are you working with?',
      'User: Around fifteen thousand.',
      'Agent: When do you want it finished?',
      'User: By the end of March.',
      'Agent: And do you make the decision?',
      'User: I do, yes.',
      'Agent: Would you like a consultation at your home?',
      'User: Yes, let us do a consultation. Thursday at 10 in the morning works.',
      'Agent: Thursday at 10. The team will confirm.',
    ].join('\n'),
  },
  {
    name: 'not interested',
    stage: 'contacted',
    transcript: [
      'Agent: Hi, is this Priya? You asked Northside Renovations about flooring.',
      'User: Oh. No, we already hired someone else for that. We are not interested any more, thanks.',
      'Agent: Understood. Thank you for your time.',
    ].join('\n'),
  },
  {
    name: 'do not call',
    stage: 'contacted',
    transcript: [
      'Agent: Hi, is this Tom? I am calling from Northside Renovations about your enquiry.',
      'User: I never asked for a call. Take me off your list and do not call me again.',
      'Agent: I am sorry. We will not call again.',
    ].join('\n'),
  },
  {
    name: 'vague, nothing stated',
    stage: 'reached',
    transcript: [
      'Agent: Hi Lena, it is the assistant from Northside Renovations. What budget do you have in mind for the deck?',
      'User: Honestly I have no idea yet, I need to talk to my husband.',
      'Agent: Of course. Is there a time you would like it done by?',
      'User: Not really. Maybe call me next week.',
      'Agent: Will do. Thank you.',
    ].join('\n'),
  },
  {
    name: 'voicemail',
    stage: 'new',
    transcript: [
      'User: Hi, you have reached Sam. I cannot take your call right now. Leave a message after the tone.',
      'Agent: Hello, this is Northside Renovations returning your enquiry. We will try again later.',
    ].join('\n'),
  },
];

async function main(): Promise<void> {
  if (!isDevEnv()) throw new Error('This script only runs with APP_ENV=dev.');
  const provider = new AnthropicPromptProvider(process.env);
  if (!provider.configured) throw new Error('No generation key is set.');

  const row = await adminDb.funnelTemplate.findUnique({ where: { id: 'inbound_lead' } });
  await disconnect();
  if (!row) throw new Error('No inbound_lead template: run pnpm db:seed.');
  const template = funnelTemplate.shape.stages.parse(row.stagesJson);
  const stages = template.map((s, position) => ({ ...s, id: s.key, position, lead_count: 0 })) as unknown as StageResponse[];
  const judged = stages.map((s) => ({ id: s.id, key: s.key, type: s.type, capture_fields: s.capture_fields }));

  let spent = 0;
  for (const call of CALLS) {
    if (spent >= BUDGET_USD) {
      console.log('\nStopped at the budget: $' + spent.toFixed(4) + ' of $' + BUDGET_USD);
      break;
    }
    try {
      const result = await provider.readCall({
        system: CALL_READING_SYSTEM_PROMPT,
        user: buildCallReadingPrompt({ funnelName: 'Inbound lead funnel', stages, currentStageKey: call.stage, transcript: call.transcript }),
        transcript: call.transcript,
        currentStageKey: call.stage,
        stageKeys: stages.map((s) => s.key),
        timeoutMs: 20_000,
      });
      const tokensIn = result.usage?.input_tokens ?? 0;
      const tokensOut = result.usage?.output_tokens ?? 0;
      const cost = ((tokensIn * PRICE.input + tokensOut * PRICE.output) / 1_000_000) * result.attempts;
      spent += cost;
      const verdict = judgeDecision({ stages: judged, current_stage_id: call.stage, threshold: 0.8, known_fields: {}, reading: result.value, transcript: call.transcript });
      const model = result.value.stage_decision;
      console.log('\n== ' + call.name + ' (at ' + call.stage + ')');
      console.log('   model:  ' + [result.value.attempt_outcome, model.decision, model.to_stage || '-', 'confidence ' + model.confidence, model.lost_reason || '-', result.value.dnc_requested ? 'DNC' : 'no DNC'].join(' | '));
      console.log('   judged: ' + [verdict.decision.decision, verdict.decision.to_stage_id ?? '-', 'would ' + verdict.decision.outcome].join(' | '));
      console.log('   adjustments: ' + (verdict.decision.adjustments.map((a) => a.kind + (a.fields.length ? '(' + a.fields.join(',') + ')' : '')).join(', ') || 'none'));
      console.log('   fields: ' + (verdict.field_updates.map((u) => u.key + '=' + String(u.value) + (u.confirmed ? '' : '?')).join(', ') || 'none'));
      console.log('   evidence kept ' + verdict.decision.evidence.length + ' of ' + model.evidence.length);
      console.log('   ' + tokensIn + ' in, ' + tokensOut + ' out, ' + result.latencyMs + ' ms, attempts ' + result.attempts + ', about $' + cost.toFixed(4));
    } catch (error) {
      if (!isProviderError(error)) throw error;
      console.log('\n== ' + call.name + ': FAILED (' + error.kind + ') ' + error.message.slice(0, 300));
      // A refused schema or a missing key will not fix itself on the next transcript.
      if (error.kind !== 'timeout' && error.kind !== 'unavailable' && error.kind !== 'rate_limited') break;
    }
  }
  console.log('\nTotal: about $' + spent.toFixed(4));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

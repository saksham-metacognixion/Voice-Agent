import { AGENT_STACK_V2_TIERS, GENERATION_PROMPTS_V2, LINT_CONFIG_V2, PLATFORM_GUARDRAILS_V2 } from './agent-stack-v2.js';

/**
 * `agent_stack_configs` version 3 — Standard transcribes `accurate`, as Premium and every
 * Arabic agent already do (ADR 0027). Nothing else changes.
 *
 * 2 Dec, staging (call_c8606832ae72ed048c0044f304c, Standard, `fast`): a caller giving a
 * phone number in groups was answered after "So let's go five", again after "two", and
 * after "One.": `fast` ends the turn 10 ms after speech stops, so each pause between digit
 * groups became a reply, and the agent asked for the number four times. `accurate` waits
 * 300 ms (ADR 0027's proof calls: no Saudi caller cut off mid-number). The cost is that much
 * on every turn; the platform's price list has no line for the mode.
 */
export const AGENT_STACK_V3_TIERS = {
  standard: { ...AGENT_STACK_V2_TIERS.standard, stt_mode: 'accurate' },
  premium: AGENT_STACK_V2_TIERS.premium,
} as const;

export const LINT_CONFIG_V3 = LINT_CONFIG_V2;
export const PLATFORM_GUARDRAILS_V3 = PLATFORM_GUARDRAILS_V2;
export const GENERATION_PROMPTS_V3 = GENERATION_PROMPTS_V2;

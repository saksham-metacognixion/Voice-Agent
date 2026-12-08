import type { CaptureField } from '@portal/schemas';

/**
 * The "Stage playbook" section of an outbound agent's prompt (CRM §8): for each open stage
 * of its funnel, the goal, what to find out, the details to capture and what never to do.
 * Pure, so C6's "Preview agent playbook" shows exactly what a generation would be given.
 *
 * The exit criterion is printed word for word under "What to find out". §8 has it rephrased;
 * that is the generation model's job and nothing here calls a model.
 */
export interface PlaybookStage {
  key: string;
  name: string;
  type: 'open' | 'won' | 'lost';
  agent_goal?: string | null;
  exit_criterion?: string | null;
  capture_fields: CaptureField[];
  must_not?: string | null;
}

export const STAGE_PLAYBOOK_HEADING = '## Stage playbook';

function fieldLine(field: CaptureField): string {
  const kind = field.type === 'enum' ? `one of: ${(field.enum ?? []).join(', ')}` : field.type;
  const what = field.description ? `: ${field.description}` : '';
  return `- ${field.key} (${kind})${what}${field.required_to_exit ? ' Needed before the lead can move on.' : ''}`;
}

function stageBlock(stage: PlaybookStage, index: number): string {
  const lines = [`### ${index + 1}. ${stage.name} (${stage.key})`];
  if (stage.agent_goal) lines.push(`Goal: ${stage.agent_goal}`);
  if (stage.exit_criterion) lines.push(`What to find out: ${stage.exit_criterion}`);
  if (stage.capture_fields.length) lines.push('Details to capture:', ...stage.capture_fields.map(fieldLine));
  if (stage.must_not) lines.push(`Never: ${stage.must_not}`);
  return lines.join('\n');
}

/** Stages in funnel order. Won and Lost are outcomes, not conversations, and are left out. */
export function stagePlaybook(funnelName: string, stages: readonly PlaybookStage[]): string {
  const open = stages.filter((s) => s.type === 'open');
  return [
    STAGE_PLAYBOOK_HEADING,
    `Each lead is at one stage of "${funnelName}". {{current_stage}} names the stage of the person on this call. Work on that stage's goal, and do not ask again for a detail the lead already gave.`,
    ...open.map(stageBlock),
  ].join('\n\n');
}

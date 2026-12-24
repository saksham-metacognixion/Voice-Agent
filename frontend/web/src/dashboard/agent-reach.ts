import type { AgentSummary } from '@portal/schemas';

/**
 * A published agent nobody can ring. The wizard buys the number at activation (W6, W7);
 * "+ New agent" and "Duplicate" skip both, and a publish adds none. Since 24 Dec such an
 * agent stays `draft` (only a connected number makes it live), and one published before
 * that may still read `live`, so the test is the published version, not the status. A
 * number still being set up counts as attached, and a released one has left the agent.
 * An unpublished draft and a paused agent keep their own badge.
 */
export function agentNeedsNumber(agent: Pick<AgentSummary, 'status' | 'published_version' | 'numbers_attached'>): boolean {
  return agent.status !== 'paused' && agent.published_version !== null && agent.numbers_attached === 0;
}

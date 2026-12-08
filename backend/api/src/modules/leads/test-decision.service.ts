import { Inject, Injectable, Logger } from '@nestjs/common';
import { withWorkspace } from '@portal/db';
import { type ModelCallReading, type TestDecisionResponse, judgeDecision, testDecisionRequest } from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import { PlatformConfigService } from '../config';
import { PROMPT_PROVIDER, type PromptProvider, type ProviderResult, isProviderError } from '../prompting/providers';
import { RedisCache, redisKeys } from '../redis';
import { CALL_READING_SYSTEM_PROMPT, buildCallReadingPrompt } from './call-reading';
import { FunnelsService } from './funnels.service';

const TEST_DECISIONS_PER_HOUR = 20;
const WINDOW_S = 3_600;
/** CRM §14.4's budget for the read. The browser is waiting, and the provider's one retry fits inside it. */
const READ_TIMEOUT_MS = 20_000;
const UNAVAILABLE = 'Testing a transcript is unavailable right now. We have been notified.';

/**
 * CRM §10 C6 "Test with a transcript" (ADR 0053 §13): a pasted transcript read against a
 * funnel, and the decision code would make of it. Synchronous and stateless like the W2
 * guided answers: no lead is read or written, nothing is stored, no credit moves, and the
 * transcript is never logged.
 */
@Injectable()
export class TestDecisionService {
  private readonly log = new Logger(TestDecisionService.name);

  constructor(
    private readonly funnels: FunnelsService,
    private readonly config: PlatformConfigService,
    private readonly cache: RedisCache,
    @Inject(PROMPT_PROVIDER) private readonly provider: PromptProvider,
  ) {}

  async test(ctx: WorkspaceContext, funnelId: string, body: unknown): Promise<TestDecisionResponse> {
    // The flag and the funnel first: a workspace without Leads learns nothing else about the route.
    const funnel = await this.funnels.get(ctx, funnelId);
    const input = testDecisionRequest.parse(body);

    if (await this.config.killSwitch('pause_generation')) {
      throw new AppError('GENERATION_PAUSED', 'Testing a transcript is paused right now. Try again shortly.');
    }
    if (!this.provider.configured) {
      this.log.error('a transcript was sent for a test decision but the prompt provider has no credentials');
      throw new AppError('NOT_CONFIGURED', UNAVAILABLE);
    }
    const paused = await withWorkspace(ctx, async (db) => (await db.tenant.findUniqueOrThrow({ where: { id: ctx.workspaceId }, select: { pausedAt: true } })).pausedAt);
    if (paused) throw new AppError('WORKSPACE_PAUSED', 'This workspace is paused. Contact support to continue.');

    const stage = funnel.stages.find((s) => s.id === input.stage_id);
    if (!stage || stage.type !== 'open') {
      throw new AppError('VALIDATION_FAILED', 'Choose the stage the lead would be at.', [{ field: 'stage_id', message: 'Choose a stage of this funnel that comes before Won and Lost.' }]);
    }

    // Read here, counted only once the model answered: an outage must not use up the hour.
    const window = redisKeys.testDecisionWindow(ctx.workspaceId);
    const used = Number(await this.cache.get(window));
    if (Number.isFinite(used) && used >= TEST_DECISIONS_PER_HOUR) {
      throw new AppError('RATE_LIMITED', 'You have tested many transcripts this hour. Try again later.');
    }

    let result: ProviderResult<ModelCallReading>;
    try {
      result = await this.provider.readCall({
        system: CALL_READING_SYSTEM_PROMPT,
        user: buildCallReadingPrompt({ funnelName: funnel.name, stages: funnel.stages, currentStageKey: stage.key, transcript: input.transcript }),
        transcript: input.transcript,
        currentStageKey: stage.key,
        stageKeys: funnel.stages.map((s) => s.key),
        timeoutMs: READ_TIMEOUT_MS,
      });
    } catch (error) {
      if (!isProviderError(error)) throw error;
      // The provider's words stay in the log; the transcript is in neither.
      this.log.warn(`test decision failed (${error.kind}): ${error.message.slice(0, 300)}`);
      if (error.kind === 'not_configured') throw new AppError('NOT_CONFIGURED', UNAVAILABLE);
      throw new AppError('UPSTREAM_UNAVAILABLE', 'We could not read that transcript just now. Try again in a moment.');
    }
    await this.cache.increment(window, WINDOW_S);

    const reading = result.value;
    const judged = judgeDecision({
      stages: funnel.stages.map((s) => ({ id: s.id, key: s.key, type: s.type, capture_fields: s.capture_fields })),
      current_stage_id: stage.id,
      threshold: funnel.auto_apply_threshold,
      known_fields: {},
      reading,
      transcript: input.transcript,
    });
    this.log.log(
      `test decision in ${result.latencyMs} ms (${result.usage?.input_tokens ?? '?'} in, ${result.usage?.output_tokens ?? '?'} out): ${reading.stage_decision.decision} → ${judged.decision.decision} / ${judged.decision.outcome}`,
    );
    return {
      attempt_outcome: reading.attempt_outcome,
      summary: reading.summary,
      sentiment: reading.sentiment,
      objections: reading.objections,
      field_updates: judged.field_updates,
      decision: judged.decision,
      threshold: funnel.auto_apply_threshold,
    };
  }
}

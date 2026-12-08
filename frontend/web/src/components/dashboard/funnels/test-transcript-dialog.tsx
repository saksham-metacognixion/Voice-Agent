'use client';

import { testFunnelDecision, useApi } from '@portal/api-client';
import type { FunnelResponse, TestDecisionResponse } from '@portal/schemas';
import { TEST_TRANSCRIPT_MAX, TEST_TRANSCRIPT_MIN } from '@portal/schemas';
import { Alert, Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Textarea } from '@portal/ui';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { Fact } from '@/src/components/dashboard/query-states';
import { errorMessage } from '@/src/lib/errors';

/**
 * C6 "Test with a transcript" (CRM §5.6): paste a call, pick the stage the lead was at, and
 * see what the funnel would decide and why. Nothing is stored and no lead is touched; each
 * run is one read by the generation model, limited per hour by the API.
 */
export function TestTranscriptDialog({ funnel, open, initialStageId, onOpenChange }: { funnel: FunnelResponse; open: boolean; initialStageId: string | null; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('dashboard.funnels.test');
  const tc = useTranslations();
  const api = useApi();
  const stages = funnel.stages.filter((s) => s.type === 'open');
  const [stageId, setStageId] = React.useState('');
  const [transcript, setTranscript] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<TestDecisionResponse | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setStageId(stages.find((s) => s.id === initialStageId)?.id ?? stages[0]?.id ?? '');
    setError(null);
    setResult(null);
    // Only when the dialog opens: the stage the builder has open is where it starts.
  }, [open]);

  const length = transcript.trim().length;
  const ready = length >= TEST_TRANSCRIPT_MIN && length <= TEST_TRANSCRIPT_MAX && Boolean(stageId);

  async function run() {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await testFunnelDecision(api, { id: funnel.id }, { transcript: transcript.trim(), stage_id: stageId }));
    } catch (e) {
      setError(errorMessage(e, tc));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent closeLabel={tc('common.close')} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <Field id="test-stage" label={t('stage')} description={t('stageHint')} className="sm:max-w-sm">
            <Select value={stageId} onValueChange={setStageId} disabled={busy}>
              <SelectTrigger id="test-stage">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {stages.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field id="test-transcript" label={t('transcript')} description={length > TEST_TRANSCRIPT_MAX ? undefined : t('transcriptHint')} error={length > TEST_TRANSCRIPT_MAX ? t('tooLong') : undefined}>
            <Textarea id="test-transcript" rows={8} value={transcript} disabled={busy} dir="auto" placeholder={t('placeholder')} onChange={(e) => setTranscript(e.target.value)} />
          </Field>
          {error ? <Alert variant="danger">{error}</Alert> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
              {tc('common.close')}
            </Button>
            <Button type="submit" loading={busy} disabled={busy || !ready}>
              {busy ? t('running') : result ? t('runAgain') : t('run')}
            </Button>
          </DialogFooter>
        </form>
        {result ? <TestResult funnel={funnel} result={result} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function TestResult({ funnel, result }: { funnel: FunnelResponse; result: TestDecisionResponse }) {
  const t = useTranslations('dashboard.funnels.test.result');
  const tr = useTranslations('dashboard.funnels.lostReasons');
  const { decision } = result;
  const stageName = (id: string | null) => funnel.stages.find((s) => s.id === id)?.name ?? '';
  const pct = (n: number) => Math.round(n * 100);
  const headline =
    decision.decision === 'advance' || decision.decision === 'won' || decision.decision === 'regress'
      ? t(`decision.${decision.decision}`, { stage: stageName(decision.to_stage_id) })
      : decision.decision === 'lost'
        ? t('decision.lost', { reason: decision.lost_reason ? tr(decision.lost_reason) : t('noReason') })
        : t(`decision.${decision.decision}`);

  return (
    <section aria-live="polite" className="flex flex-col gap-4 border-t border-border pt-4">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold">{headline}</h3>
          <Badge variant={decision.outcome === 'apply' ? 'success' : decision.outcome === 'review' ? 'warning' : 'outline'}>{t(`outcome.${decision.outcome}`)}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">{t(`outcomeHint.${decision.outcome}`)}</p>
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Fact label={t('confidence')}>{t('percent', { pct: pct(decision.confidence) })}</Fact>
        <Fact label={t('threshold')}>{t('percent', { pct: pct(result.threshold) })}</Fact>
        <Fact label={t('call')}>{t(`callOutcome.${result.attempt_outcome}`)}</Fact>
        <Fact label={t('sentiment')}>{t(`sentiments.${result.sentiment}`)}</Fact>
      </dl>

      {decision.skipped_stage_ids.length > 0 ? <p className="text-sm">{t('skipped', { stages: decision.skipped_stage_ids.map(stageName).filter(Boolean).join(', ') })}</p> : null}

      {decision.adjustments.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-sm font-semibold">{t('adjustments')}</h4>
          <ul className="flex list-disc flex-col gap-1 ps-5 text-sm">
            {decision.adjustments.map((a, i) => (
              <li key={i}>{t(`adjustment.${a.kind}`, { fields: a.fields.join(', ') })}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <h4 className="text-sm font-semibold">{t('evidence')}</h4>
        {decision.evidence.length > 0 ? (
          <ul className="flex flex-col gap-1.5">
            {decision.evidence.map((quote, i) => (
              <li key={i} dir="auto" className="rounded-md bg-muted/50 px-3 py-2 text-sm">
                {quote}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{t('noEvidence')}</p>
        )}
      </div>

      {result.field_updates.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-sm font-semibold">{t('fields')}</h4>
          <ul className="flex flex-col gap-1.5 text-sm">
            {result.field_updates.map((u) => (
              <li key={u.key} className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium">{u.key}</span>
                <span dir="auto">{String(u.value)}</span>
                {u.confirmed ? null : <Badge variant="outline">{t('unconfirmed')}</Badge>}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {result.summary ? (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-sm font-semibold">{t('summary')}</h4>
          <p dir="auto" className="text-sm text-muted-foreground">
            {result.summary}
          </p>
        </div>
      ) : null}
    </section>
  );
}

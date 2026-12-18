'use client';

import { startHubSpotImport, useApi, useGetHubSpotImport, useGetHubSpotLists } from '@portal/api-client';
import { HUBSPOT_IMPORT_MAX_READ, type FunnelResponse, type HubSpotImportRun } from '@portal/schemas';
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input, Progress, RadioCard, RadioGroup, toast } from '@portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { track } from '@/src/analytics/posthog';
import { useFunnels } from '@/src/components/dashboard/funnels/funnel-bits';
import { Lines, LoadError } from '@/src/components/dashboard/query-states';
import {
  chosenWorkflowId,
  importPanel,
  importPercent,
  importSummary,
  workflowChoice,
  workflowStageNames,
} from '@/src/dashboard/hubspot-import-view';
import { errorMessage } from '@/src/lib/errors';
import { formatDateTime, formatNumber } from '@/src/lib/format';
import { routes } from '@/src/routes';

/** The two apps an import can read from. Each has the same copy keys under its own name. */
export type ImportProvider = 'hubspot' | 'zoho';

const IMPORT_KEY = ['getHubSpotImport'];
const POLL_MS = 3_000;

/**
 * "Import contacts" in the HubSpot panel: one HubSpot list into the workspace's leads. The
 * customer picks a list; the workflow is asked for only when there is more than one. While a
 * run is going the section shows its progress, and afterwards what came in and what was left out.
 */
export function HubSpotImport({ onReconnect, reconnecting, sendsBack }: { onReconnect: () => void; reconnecting: boolean; sendsBack: string | null }) {
  const t = useTranslations('dashboard.settings.automations.hubspot.import');
  const api = useApi();
  const [open, setOpen] = React.useState(false);
  const status = useGetHubSpotImport(api, {
    // A workspace without Leads answers 403; that is an answer, not something to retry.
    retry: false,
  });
  const running = status.data?.run?.status === 'running';
  const refetch = status.refetch;
  React.useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void refetch(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [running, refetch]);

  const view = importPanel(status.data);
  if (view.kind === 'none') return null;

  return (
    <section aria-labelledby="hubspot-import-heading" className="flex flex-col items-start gap-3 border-t border-border pt-3">
      <div>
        <h4 id="hubspot-import-heading" className="text-sm font-semibold">
          {t('title')}
        </h4>
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
      </div>

      {view.kind === 'reconnect' ? (
        <Alert
          variant="warning"
          className="self-stretch"
          title={t('reconnectTitle')}
          actions={
            <Button size="sm" onClick={onReconnect} loading={reconnecting} disabled={reconnecting}>
              {t('reconnect')}
            </Button>
          }
        >
          {t('reconnectBody')}
        </Alert>
      ) : null}

      {view.kind === 'running' ? <RunningImport run={view.run} /> : null}

      {view.kind === 'ready' ? (
        <>
          {view.last ? <LastImport run={view.last} maxLeads={status.data?.max_leads ?? 0} /> : null}
          {view.room === 0 ? (
            <Alert
              variant="warning"
              className="self-stretch"
              actions={
                <Button asChild variant="outline" size="sm">
                  <Link href={routes.app.wallet}>{t('seePacks')}</Link>
                </Button>
              }
            >
              {t('planFull')}
            </Alert>
          ) : (
            <Button variant={view.last ? 'outline' : 'primary'} onClick={() => setOpen(true)}>
              {t('open')}
            </Button>
          )}
          <ImportDialog open={open} onOpenChange={setOpen} sendsBack={sendsBack} />
        </>
      ) : null}
    </section>
  );
}

/** A run in progress: how far through the list it is and how many leads it has made. */
export function RunningImport({ run, provider = 'hubspot' }: { run: HubSpotImportRun; provider?: ImportProvider }) {
  const t = useTranslations(`dashboard.settings.automations.${provider}.import`);
  const percent = importPercent(run);
  const name = run.list.name ?? t('unnamedList');
  return (
    <div className="flex flex-col gap-2 self-stretch" role="status">
      <p className="text-sm font-medium">
        {t.rich('running', { list: name, b: (chunks) => <span dir="auto">{chunks}</span> })}
      </p>
      <Progress value={percent ?? 0} indeterminate={percent === null} aria-label={t('progressLabel')} className="motion-reduce:[&>div]:animate-none" />
      <p className="text-sm text-muted-foreground">
        {run.list.size === null
          ? t('checked', { read: formatNumber(run.counts.read) })
          : t('checkedOf', { read: formatNumber(run.counts.read), size: formatNumber(run.list.size) })}
        {' · '}
        {t('addedSoFar', { count: formatNumber(run.counts.created) })}
      </p>
      <p className="text-sm text-muted-foreground">{t('canLeave')}</p>
    </div>
  );
}

/** The newest finished run: what was imported, what was already here, what was skipped and why. */
export function LastImport({ run, maxLeads, provider = 'hubspot' }: { run: HubSpotImportRun; maxLeads: number; provider?: ImportProvider }) {
  const t = useTranslations(`dashboard.settings.automations.${provider}.import`);
  const summary = importSummary(run);
  const failed = run.status === 'failed';
  const reasons = [
    { key: 'noPhone', count: summary.noPhone },
    { key: 'invalidPhone', count: summary.invalidPhone },
    { key: 'gone', count: summary.gone },
  ].filter((reason) => reason.count > 0);

  return (
    <div className="flex flex-col gap-3 self-stretch rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <p className="text-sm font-medium">
          {t('lastTitle')}
          {': '}
          <span dir="auto" className="[overflow-wrap:anywhere]">
            {run.list.name ?? t('unnamedList')}
          </span>
        </p>
        {run.finished_at ? (
          <time dateTime={run.finished_at} className="text-xs text-muted-foreground">
            {formatDateTime(run.finished_at)}
          </time>
        ) : null}
      </div>

      {failed && run.failure ? (
        <Alert variant="danger" title={t('failedTitle')}>
          {t(`failed.${run.failure}`)}
        </Alert>
      ) : null}

      <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm sm:max-w-sm">
        <dt>{t('summary.imported')}</dt>
        <dd className="text-end font-medium tabular-nums">{formatNumber(summary.imported)}</dd>
        <dt>{t('summary.existing')}</dt>
        <dd className="text-end font-medium tabular-nums">{formatNumber(summary.existing)}</dd>
        {summary.filled > 0 ? (
          <>
            <dt className="ps-4 text-muted-foreground">{t('summary.filled')}</dt>
            <dd className="text-end tabular-nums text-muted-foreground">{formatNumber(summary.filled)}</dd>
          </>
        ) : null}
        <dt>{t('summary.skipped')}</dt>
        <dd className="text-end font-medium tabular-nums">{formatNumber(summary.skipped)}</dd>
        {reasons.map((reason) => (
          <React.Fragment key={reason.key}>
            <dt className="ps-4 text-muted-foreground">{t(`summary.${reason.key}`)}</dt>
            <dd className="text-end tabular-nums text-muted-foreground">{formatNumber(reason.count)}</dd>
          </React.Fragment>
        ))}
      </dl>

      {summary.existing > 0 ? <p className="text-sm text-muted-foreground">{t(summary.filled > 0 ? 'existingKept' : 'existingUntouched')}</p> : null}
      {run.stopped ? (
        <p className="text-sm text-warning-emphasis">
          {t(`stopped.${run.stopped}`, { max: formatNumber(run.stopped === 'max_read' ? HUBSPOT_IMPORT_MAX_READ : maxLeads) })}
        </p>
      ) : null}
      {summary.imported > 0 || summary.existing > 0 ? (
        <Button asChild variant="link" className="h-auto self-start p-0 max-sm:min-h-11">
          <Link href={routes.app.leads}>{t('seeLeads')}</Link>
        </Button>
      ) : null}
    </div>
  );
}

function ImportDialog({ open, onOpenChange, sendsBack }: { open: boolean; onOpenChange: (open: boolean) => void; sendsBack: string | null }) {
  const t = useTranslations('dashboard.settings.automations.hubspot.import');
  const tc = useTranslations();
  const api = useApi();
  const queryClient = useQueryClient();
  const [search, setSearch] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [listId, setListId] = React.useState('');
  const [picked, setPicked] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // The lists are read from HubSpot on every search, so wait for the typing to stop.
  React.useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 350);
    return () => window.clearTimeout(timer);
  }, [search]);
  React.useEffect(() => {
    if (!open) return;
    setSearch('');
    setQuery('');
    setListId('');
    setPicked(null);
    setError(null);
  }, [open]);

  const lists = useGetHubSpotLists(api, query ? { query } : undefined, { enabled: open, staleTime: 30_000, retry: false });
  const funnels = useFunnels();
  const choice = workflowChoice(funnels.data?.funnels);
  const workflowId = chosenWorkflowId(choice, picked);
  const items = lists.data?.items ?? [];
  const selected = items.some((list) => list.id === listId);

  async function start() {
    if (!selected || !workflowId) return;
    setBusy(true);
    setError(null);
    try {
      const status = await startHubSpotImport(api, { list_id: listId, funnel_id: workflowId });
      queryClient.setQueryData(IMPORT_KEY, status);
      track('integration_import_started', { provider: 'hubspot', workflows: choice.kind === 'choose' ? choice.workflows.length : 1 });
      toast.success(t('started'));
      onOpenChange(false);
    } catch (e) {
      setError(errorMessage(e, tc));
      // Someone else started one, or the account changed: show the section as it is now.
      void queryClient.invalidateQueries({ queryKey: IMPORT_KEY });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent closeLabel={tc('common.close')} className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogBody')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          <div className="flex flex-col gap-2">
            <Field id="hubspot-list-search" label={t('list.label')}>
              <Input id="hubspot-list-search" type="search" value={search} maxLength={100} placeholder={t('list.search')} onChange={(e) => setSearch(e.target.value)} dir="auto" />
            </Field>
            {lists.isPending ? (
              <Lines count={3} />
            ) : lists.isError ? (
              <LoadError compact error={lists.error} onRetry={() => void lists.refetch()} />
            ) : items.length === 0 ? (
              <Alert variant="neutral">{t(query ? 'list.noMatch' : 'list.empty')}</Alert>
            ) : (
              <>
                <RadioGroup value={listId} onValueChange={setListId} aria-label={t('list.label')} className="grid max-h-64 gap-2 overflow-y-auto p-0.5">
                  {items.map((list) => (
                    <RadioCard
                      key={list.id}
                      value={list.id}
                      className="cursor-pointer shadow-none"
                      title={<span dir="auto" className="[overflow-wrap:anywhere]">{list.name}</span>}
                      description={list.size === null ? undefined : t('list.size', { count: list.size })}
                    />
                  ))}
                </RadioGroup>
                {lists.data?.more ? <p className="text-xs text-muted-foreground">{t('list.more')}</p> : null}
              </>
            )}
          </div>

          <WorkflowStep choice={choice} loading={funnels.isPending} error={funnels.isError ? funnels.error : null} onRetry={() => void funnels.refetch()} picked={picked} onPick={setPicked} />

          <ul className="flex list-disc flex-col gap-1 ps-5 text-sm text-muted-foreground">
            <li>{t('rules.consent')}</li>
            <li>{t('rules.existing')}</li>
            <li>{t('rules.noPhone')}</li>
            <li>{sendsBack ? t('rules.hubspotFields', { name: sendsBack }) : t('rules.hubspotUntouched')}</li>
          </ul>

          {error ? <Alert variant="danger">{error}</Alert> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
              {tc('common.cancel')}
            </Button>
            <Button type="submit" loading={busy} disabled={busy || !selected || !workflowId}>
              {t('start')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export type WorkflowChoice = ReturnType<typeof workflowChoice<FunnelResponse>>;

/** Where the contacts go: said in a sentence for one workflow, asked for several, explained for none. */
export function WorkflowStep({
  provider = 'hubspot',
  choice,
  loading,
  error,
  onRetry,
  picked,
  onPick,
}: {
  choice: WorkflowChoice;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  picked: string | null;
  onPick: (id: string) => void;
  provider?: ImportProvider;
}) {
  const t = useTranslations(`dashboard.settings.automations.${provider}.import.workflow`);
  const labelId = `${provider}-import-workflow`;
  if (loading) return <Lines count={2} />;
  if (error) return <LoadError compact error={error} onRetry={onRetry} />;

  if (choice.kind === 'none')
    return (
      <Alert
        variant="warning"
        title={t('noneTitle')}
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href={routes.app.leadFunnels}>{t('noneLink')}</Link>
          </Button>
        }
      >
        {t('noneBody')}
      </Alert>
    );

  if (choice.kind === 'one') {
    const first = choice.workflow.stages[0]?.name;
    return (
      <p className="text-sm">
        {t.rich(first ? 'oneAt' : 'one', {
          name: choice.workflow.name,
          stage: first ?? '',
          b: (chunks) => (
            <span dir="auto" className="font-medium">
              {chunks}
            </span>
          ),
        })}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div>
        <p id={labelId} className="text-sm font-medium">
          {t('label')}
        </p>
        <p className="text-xs text-muted-foreground">{t('hint')}</p>
      </div>
      <RadioGroup value={picked ?? ''} onValueChange={onPick} aria-labelledby={labelId} className="grid gap-2">
        {choice.workflows.map((workflow) => (
          <RadioCard
            key={workflow.id}
            value={workflow.id}
            className="cursor-pointer shadow-none"
            title={
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span dir="auto" className="[overflow-wrap:anywhere]">
                  {workflow.name}
                </span>
                {workflow.is_default ? <span className="text-xs font-normal text-muted-foreground">{t('default')}</span> : null}
              </span>
            }
            description={
              <span dir="auto">{t('stages', { names: workflowStageNames(workflow).join(' · ') })}</span>
            }
          />
        ))}
      </RadioGroup>
    </div>
  );
}

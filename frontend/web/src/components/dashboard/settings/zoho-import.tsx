'use client';

import { startZohoImport, useApi, useGetZohoImport, useGetZohoViews } from '@portal/api-client';
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, RadioCard, RadioGroup, toast } from '@portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { track } from '@/src/analytics/posthog';
import { useFunnels } from '@/src/components/dashboard/funnels/funnel-bits';
import { Lines, LoadError } from '@/src/components/dashboard/query-states';
import { LastImport, RunningImport, WorkflowStep } from '@/src/components/dashboard/settings/hubspot-import';
import { chosenWorkflowId, importPanel, workflowChoice } from '@/src/dashboard/hubspot-import-view';
import { errorMessage } from '@/src/lib/errors';
import { routes } from '@/src/routes';

const IMPORT_KEY = ['getZohoImport'];
const POLL_MS = 3_000;

/**
 * "Import leads" in the Zoho CRM panel: one view of Zoho's Leads into the workspace's leads.
 * Zoho does not say how many leads a view holds, so a run shows a count and no percentage.
 */
export function ZohoImport({ onReconnect, reconnecting, sendsBack }: { onReconnect: () => void; reconnecting: boolean; sendsBack: string | null }) {
  const t = useTranslations('dashboard.settings.automations.zoho.import');
  const api = useApi();
  const [open, setOpen] = React.useState(false);
  const status = useGetZohoImport(api, {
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
    <section aria-labelledby="zoho-import-heading" className="flex flex-col items-start gap-3 border-t border-border pt-3">
      <div>
        <h4 id="zoho-import-heading" className="text-sm font-semibold">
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

      {view.kind === 'running' ? <RunningImport run={view.run} provider="zoho" /> : null}

      {view.kind === 'ready' ? (
        <>
          {view.last ? <LastImport run={view.last} maxLeads={status.data?.max_leads ?? 0} provider="zoho" /> : null}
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

function ImportDialog({ open, onOpenChange, sendsBack }: { open: boolean; onOpenChange: (open: boolean) => void; sendsBack: string | null }) {
  const t = useTranslations('dashboard.settings.automations.zoho.import');
  const tc = useTranslations();
  const api = useApi();
  const queryClient = useQueryClient();
  const [viewId, setViewId] = React.useState('');
  const [picked, setPicked] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setViewId('');
    setPicked(null);
    setError(null);
  }, [open]);

  const views = useGetZohoViews(api, { enabled: open, staleTime: 30_000, retry: false });
  const funnels = useFunnels();
  const choice = workflowChoice(funnels.data?.funnels);
  const workflowId = chosenWorkflowId(choice, picked);
  const items = views.data?.items ?? [];
  const selected = items.some((item) => item.id === viewId);

  async function start() {
    if (!selected || !workflowId) return;
    setBusy(true);
    setError(null);
    try {
      const status = await startZohoImport(api, { view_id: viewId, funnel_id: workflowId });
      queryClient.setQueryData(IMPORT_KEY, status);
      track('integration_import_started', { provider: 'zoho', workflows: choice.kind === 'choose' ? choice.workflows.length : 1 });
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
            <p id="zoho-import-view" className="text-sm font-medium">
              {t('list.label')}
            </p>
            {views.isPending ? (
              <Lines count={3} />
            ) : views.isError ? (
              <LoadError compact error={views.error} onRetry={() => void views.refetch()} />
            ) : items.length === 0 ? (
              <Alert variant="neutral">{t('list.empty')}</Alert>
            ) : (
              <RadioGroup value={viewId} onValueChange={setViewId} aria-labelledby="zoho-import-view" className="grid max-h-64 gap-2 overflow-y-auto p-0.5">
                {items.map((item) => (
                  <RadioCard
                    key={item.id}
                    value={item.id}
                    className="cursor-pointer shadow-none"
                    title={
                      <span dir="auto" className="[overflow-wrap:anywhere]">
                        {item.name}
                      </span>
                    }
                  />
                ))}
              </RadioGroup>
            )}
          </div>

          <WorkflowStep
            provider="zoho"
            choice={choice}
            loading={funnels.isPending}
            error={funnels.isError ? funnels.error : null}
            onRetry={() => void funnels.refetch()}
            picked={picked}
            onPick={setPicked}
          />

          <ul className="flex list-disc flex-col gap-1 ps-5 text-sm text-muted-foreground">
            <li>{t('rules.consent')}</li>
            <li>{t('rules.existing')}</li>
            <li>{t('rules.noPhone')}</li>
            <li>{t('rules.converted')}</li>
            <li>{sendsBack ? t('rules.fields', { name: sendsBack }) : t('rules.untouched')}</li>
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

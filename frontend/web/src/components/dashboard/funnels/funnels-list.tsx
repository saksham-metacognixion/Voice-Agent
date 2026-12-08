'use client';

import { archiveFunnel, updateFunnel, useApi } from '@portal/api-client';
import type { FunnelResponse } from '@portal/schemas';
import { Alert, Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, EmptyState, Skeleton, toast } from '@portal/ui';
import { Archive, MoreHorizontal, Plus, Star, Workflow } from 'lucide-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { ConfirmDialog } from '@/src/components/dashboard/confirm-dialog';
import { DataTable, type DataColumn } from '@/src/components/dashboard/data-table';
import { LoadError } from '@/src/components/dashboard/query-states';
import { PageHeader } from '@/src/components/shell/portal-shell';
import { needsRepublish } from '@/src/dashboard/funnels-view';
import { errorMessage } from '@/src/lib/errors';
import { useRole } from '@/src/workspace/use-role';
import { useFunnelCache, useFunnels } from './funnel-bits';
import { NewFunnelDialog } from './new-funnel-dialog';

/**
 * C6 list (CRM §10): one row per funnel with what the spec's row says — stages, lists, the
 * outbound agent and its version, conversion — and Edit. Owners and admins create, set the
 * default and archive; everyone else reads.
 */
export function FunnelsList({ onOpen }: { onOpen: (funnelId: string) => void }) {
  const t = useTranslations('dashboard.funnels');
  const tc = useTranslations();
  const api = useApi();
  const { canAdmin } = useRole();
  const funnels = useFunnels();
  const cache = useFunnelCache();
  const [creating, setCreating] = React.useState(false);
  const [archiving, setArchiving] = React.useState<FunnelResponse | null>(null);
  const [agentInfo, setAgentInfo] = React.useState(false);

  const data = funnels.data;
  const active = (data?.funnels ?? []).filter((f) => f.status === 'active');
  const archived = (data?.funnels ?? []).filter((f) => f.status === 'archived');
  const atLimit = data ? data.usage.funnels >= data.limits.max_funnels : false;

  async function makeDefault(funnel: FunnelResponse) {
    try {
      cache(await updateFunnel(api, { id: funnel.id }, { is_default: true }));
      toast.success(t('defaultSet', { name: funnel.name }));
    } catch (e) {
      toast.error(errorMessage(e, tc));
    }
  }

  const columns: Array<DataColumn<FunnelResponse>> = [
    {
      key: 'name',
      header: t('columns.name'),
      card: 'title',
      cell: (f) => (
        <span className="flex flex-wrap items-center gap-2 font-medium">
          <span dir="auto">{f.name}</span>
          {f.is_default ? <Badge variant="primary">{t('default')}</Badge> : null}
          {f.status === 'archived' ? <Badge variant="outline">{t('archived')}</Badge> : null}
        </span>
      ),
    },
    { key: 'stages', header: t('columns.stages'), align: 'right', cell: (f) => f.stages.length },
    { key: 'lists', header: t('columns.lists'), align: 'right', cell: (f) => f.list_count },
    {
      key: 'agent',
      header: t('columns.agent'),
      cell: (f) =>
        f.agent ? (
          <span className="flex flex-wrap items-center gap-2">
            <span dir="auto">{f.agent.version_no === null ? f.agent.name : t(f.agent.published ? 'agentVersion' : 'agentDraft', { name: f.agent.name, version: f.agent.version_no })}</span>
            {needsRepublish(f) ? <Badge variant="warning">{t('republish')}</Badge> : null}
          </span>
        ) : (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
            <span className="text-muted-foreground">{t('noAgent')}</span>
            {canAdmin && f.status === 'active' ? (
              <Button variant="link" size="sm" className="h-auto p-0 max-sm:min-h-11" onClick={() => setAgentInfo(true)}>
                {t('createAgent')}
              </Button>
            ) : null}
          </span>
        ),
    },
    {
      key: 'conversion',
      header: t('columns.conversion'),
      align: 'right',
      cell: (f) =>
        f.conversion ? (
          <span title={t('conversionDetail', { won: f.conversion.won, entered: f.conversion.entered, days: f.conversion.window_days })}>{t('conversionValue', { pct: f.conversion.pct, days: f.conversion.window_days })}</span>
        ) : (
          <span className="text-muted-foreground" title={t('conversionNone')}>
            –
          </span>
        ),
    },
    {
      key: 'actions',
      header: <span className="sr-only">{tc('common.actions')}</span>,
      card: 'actions',
      align: 'right',
      cell: (f) => (
        <div className="flex w-full justify-end gap-2 sm:w-auto" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          <Button variant="outline" size="sm" className="flex-1 max-sm:h-11 sm:flex-none" onClick={() => onOpen(f.id)}>
            {canAdmin && f.status === 'active' ? t('edit') : t('view')}
          </Button>
          {canAdmin && f.status === 'active' && !f.is_default ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" className="max-sm:size-11" aria-label={t('moreActions', { name: f.name })}>
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void makeDefault(f)}>
                  <Star /> {t('makeDefault')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem destructive onSelect={() => setArchiving(f)}>
                  <Archive /> {t('archive')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      ),
    },
  ];

  const newButton = canAdmin ? (
    <Button onClick={() => setCreating(true)} disabled={!data || atLimit}>
      <Plus /> {t('new')}
    </Button>
  ) : undefined;

  return (
    <>
      <PageHeader title={t('title')} description={t('subtitle')} actions={newButton} />
      {funnels.isPending ? (
        <div className="flex flex-col gap-2" aria-busy>
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : funnels.isError ? (
        <LoadError title={t('loadFailed')} error={funnels.error} onRetry={() => void funnels.refetch()} />
      ) : active.length === 0 && archived.length === 0 ? (
        <EmptyState icon={<Workflow />} title={t('empty')} description={t('emptyHint')} action={newButton} />
      ) : (
        <div className="flex flex-col gap-6">
          {canAdmin && atLimit && data ? <Alert variant="neutral">{t('atLimit', { n: data.limits.max_funnels })}</Alert> : null}
          <DataTable rows={active} columns={columns} rowKey={(f) => f.id} label={t('listLabel')} onRowClick={(f) => onOpen(f.id)} />
          {archived.length > 0 ? (
            <section className="flex flex-col gap-2">
              <h2 className="text-sm font-semibold">{t('archivedHeading')}</h2>
              <DataTable rows={archived} columns={columns} rowKey={(f) => f.id} label={t('archivedHeading')} onRowClick={(f) => onOpen(f.id)} />
            </section>
          ) : null}
        </div>
      )}

      <NewFunnelDialog open={creating} onOpenChange={setCreating} onCreated={(f) => onOpen(f.id)} />
      <AgentNotAvailableDialog open={agentInfo} onOpenChange={setAgentInfo} />
      <ConfirmDialog
        open={archiving !== null}
        onOpenChange={(open) => (open ? undefined : setArchiving(null))}
        title={t('archiveDialog.title', { name: archiving?.name ?? '' })}
        description={t('archiveDialog.description')}
        consequences={[t('archiveDialog.keeps'), t('archiveDialog.noChanges')]}
        confirmLabel={t('archive')}
        onConfirm={async () => {
          if (!archiving) return;
          cache(await archiveFunnel(api, { id: archiving.id }));
          toast.success(t('archivedToast', { name: archiving.name }));
          setArchiving(null);
        }}
      />
    </>
  );
}

/**
 * "Create agent" for a funnel with none. The outbound agent (CRM §8) is made in the agent
 * wizard from a template that does not exist yet, so this says so instead of opening one.
 */
export function AgentNotAvailableDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('dashboard.funnels.agentDialog');
  const tc = useTranslations();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={tc('common.close')}>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('body')}</DialogDescription>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{t('meanwhile')}</p>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>{tc('common.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

'use client';

import { reorderFunnelStages, updateFunnel, updateFunnelStage, useApi } from '@portal/api-client';
import type { FunnelResponse } from '@portal/schemas';
import { Alert, Badge, Button, EmptyState, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger, toast } from '@portal/ui';
import { ArrowLeft, FlaskConical, ScrollText, TriangleAlert, Workflow } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { ConfirmDialog } from '@/src/components/dashboard/confirm-dialog';
import { LoadError } from '@/src/components/dashboard/query-states';
import { type SettingsDraft, type StageDraft, builderRoom, draftOf, hasChanges, needsRepublish, orderedStages, settingsOf, settingsPatch, stageDraftProblems, stagePatch } from '@/src/dashboard/funnels-view';
import { errorMessage } from '@/src/lib/errors';
import { agentPath } from '@/src/routes';
import { useRole } from '@/src/workspace/use-role';
import { useFunnelCache, useFunnels } from './funnel-bits';
import { FunnelSettings } from './funnel-settings';
import { AgentNotAvailableDialog } from './funnels-list';
import { PlaybookSheet } from './playbook-sheet';
import { AddStageDialog, DeleteStageDialog, SetTypeDialog } from './stage-dialogs';
import { StageEditor } from './stage-editor';
import { StageStrip } from './stage-strip';
import { TestTranscriptDialog } from './test-transcript-dialog';

/**
 * C6 builder (CRM §10) for one funnel: the stage strip, the editor for the stage that is
 * open, and the funnel's settings. Edits to a stage's fields and to the settings are drafts
 * laid over what the API last answered, sent together by Save; adding, reordering, removing
 * a stage and changing its type act at once, as the spec's strip does.
 */
export function FunnelBuilder({ id, stageId, onStage, onBack }: { id: string; stageId: string | null; onStage: (stageId: string | null) => void; onBack: () => void }) {
  const t = useTranslations('dashboard.funnels.builder');
  const tc = useTranslations();
  const api = useApi();
  const { canAdmin, canEdit: canTest } = useRole();
  const funnels = useFunnels();
  const cache = useFunnelCache();
  const funnel = funnels.data?.funnels.find((f) => f.id === id);

  const [stageDrafts, setStageDrafts] = React.useState<Record<string, StageDraft>>({});
  const [settings, setSettings] = React.useState<SettingsDraft | null>(null);
  const [tab, setTab] = React.useState<'stages' | 'settings'>('stages');
  const [saving, setSaving] = React.useState(false);
  const [acting, setActing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [dialog, setDialog] = React.useState<'add' | 'playbook' | 'test' | 'agent' | null>(null);
  const [deleting, setDeleting] = React.useState<string | null>(null);
  const [typing, setTyping] = React.useState<{ stageId: string; type: 'won' | 'lost' } | null>(null);
  const [leaving, setLeaving] = React.useState(false);

  const stages = React.useMemo(() => (funnel ? orderedStages(funnel) : []), [funnel]);
  const patches = React.useMemo(
    () => stages.map((s) => ({ stage: s, draft: stageDrafts[s.id] ?? draftOf(s) })).map((x) => ({ ...x, patch: stagePatch(x.stage, x.draft), problems: stageDraftProblems(x.stage.type, x.draft) })),
    [stages, stageDrafts],
  );
  const dirtyStages = patches.filter((p) => hasChanges(p.patch));
  const settingsChange = funnel && settings ? settingsPatch(funnel, settings) : {};
  const dirty = dirtyStages.length > 0 || hasChanges(settingsChange);
  const blocked = dirtyStages.some((p) => p.problems.length > 0) || (settings !== null && !settings.name.trim());

  React.useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (funnels.isPending) {
    return (
      <div className="flex flex-col gap-3" aria-busy>
        <Skeleton className="h-9 w-64" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (funnels.isError) return <LoadError title={t('loadFailed')} error={funnels.error} onRetry={() => void funnels.refetch()} />;
  if (!funnel || !funnels.data) {
    return (
      <EmptyState
        icon={<Workflow />}
        title={t('notFound')}
        action={
          <Button variant="outline" onClick={onBack}>
            {t('back')}
          </Button>
        }
      />
    );
  }

  const limits = funnels.data.limits;
  const canEdit = canAdmin && funnel.status === 'active';
  const busy = saving || acting;
  const selected = stages.find((s) => s.id === stageId) ?? stages[0]!;
  const current = patches.find((p) => p.stage.id === selected.id)!;
  const otherFunnels = funnels.data.funnels.filter((f) => f.id !== funnel.id && f.status === 'active');
  const room = builderRoom(funnel, limits);

  function accept(next: FunnelResponse) {
    cache(next);
    setError(null);
  }

  function leave() {
    if (dirty) setLeaving(true);
    else onBack();
  }

  async function save() {
    if (!funnel || !dirty || blocked || busy) return;
    setSaving(true);
    setError(null);
    let latest: FunnelResponse | null = null;
    try {
      // One stage at a time: each answer is the whole funnel, and a refusal names the stage it stopped at.
      for (const { stage, patch } of dirtyStages) {
        latest = await updateFunnelStage(api, { id: funnel.id, stageId: stage.id }, patch);
        setStageDrafts((drafts) => {
          const { [stage.id]: _saved, ...rest } = drafts;
          return rest;
        });
      }
      if (hasChanges(settingsChange)) {
        latest = await updateFunnel(api, { id: funnel.id }, settingsChange);
        setSettings(null);
      }
      toast.success(t('saved'));
    } catch (e) {
      setError(errorMessage(e, tc));
    } finally {
      if (latest) cache(latest);
      setSaving(false);
    }
  }

  async function reorder(openIds: string[]) {
    if (!funnel || busy) return;
    setActing(true);
    try {
      accept(await reorderFunnelStages(api, { id: funnel.id }, { stage_ids: openIds }));
    } catch (e) {
      setError(errorMessage(e, tc));
    } finally {
      setActing(false);
    }
  }

  const agent = funnel.agent;
  return (
    <div className="flex flex-col gap-5 pb-24 sm:pb-0">
      <div className="flex flex-col gap-3">
        <Button variant="link" className="h-auto self-start p-0 text-muted-foreground max-sm:min-h-11" onClick={leave}>
          <ArrowLeft className="rtl:rotate-180" /> {t('back')}
        </Button>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0">
            <h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight">
              <span dir="auto">{funnel.name}</span>
              {funnel.is_default ? <Badge variant="primary">{t('default')}</Badge> : null}
              {funnel.status === 'archived' ? <Badge variant="outline">{t('archived')}</Badge> : null}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('stagesUsed', { used: room.stages.used, max: room.stages.max })}
              {agent ? ` · ${agent.version_no === null ? agent.name : t(agent.published ? 'agentVersion' : 'agentDraft', { name: agent.name, version: agent.version_no })}` : ` · ${t('noAgent')}`}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setDialog('playbook')}>
              <ScrollText /> {t('preview')}
            </Button>
            {canTest ? (
              <Button variant="outline" onClick={() => setDialog('test')}>
                <FlaskConical /> {t('test')}
              </Button>
            ) : null}
            {canEdit && !agent ? (
              <Button variant="outline" onClick={() => setDialog('agent')}>
                {t('createAgent')}
              </Button>
            ) : null}
            {canTest && agent && needsRepublish(funnel) ? (
              <Button variant="outline" asChild>
                <Link href={agentPath(agent.id, 'test')}>
                  <TriangleAlert className="text-warning-emphasis" /> {t('publishAgent')}
                </Link>
              </Button>
            ) : null}
            {canEdit ? (
              <Button className="max-sm:hidden" onClick={() => void save()} loading={saving} disabled={!dirty || blocked || busy}>
                {tc('common.save')}
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {funnel.status === 'archived' ? <Alert variant="neutral">{t('archivedNotice')}</Alert> : !canAdmin ? <Alert variant="neutral">{t('readOnly')}</Alert> : null}
      {agent && needsRepublish(funnel) ? <Alert variant="warning">{t('republishNotice', { name: agent.name })}</Alert> : null}
      {error ? <Alert variant="danger">{error}</Alert> : null}

      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
        <TabsList>
          <TabsTrigger value="stages">{t('tabs.stages')}</TabsTrigger>
          <TabsTrigger value="settings">
            {t('tabs.settings')}
            {hasChanges(settingsChange) ? <span className="sr-only"> ({tc('common.unsaved')})</span> : null}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="stages" className="flex flex-col gap-5">
          <StageStrip
            stages={stages}
            selectedId={selected.id}
            dirtyIds={new Set(dirtyStages.map((p) => p.stage.id))}
            canEdit={canEdit}
            canAdd={room.stages.canAdd}
            busy={busy}
            onSelect={onStage}
            onReorder={(ids) => void reorder(ids)}
            onAdd={() => setDialog('add')}
          />
          {canEdit && !room.stages.canAdd ? <p className="text-sm text-muted-foreground">{t('stagesFull', { max: room.stages.max })}</p> : null}
          <StageEditor
            key={selected.id}
            funnel={funnel}
            stage={selected}
            draft={current.draft}
            problems={hasChanges(current.patch) ? current.problems : []}
            limits={limits}
            room={room}
            otherFunnels={otherFunnels}
            canEdit={canEdit}
            busy={busy}
            onChange={(draft) => setStageDrafts((drafts) => ({ ...drafts, [selected.id]: draft }))}
            onSetType={(type) => setTyping({ stageId: selected.id, type })}
            onDelete={() => setDeleting(selected.id)}
          />
        </TabsContent>
        <TabsContent value="settings">
          <FunnelSettings funnel={funnel} draft={settings ?? settingsOf(funnel)} limits={limits} otherFunnels={otherFunnels} canEdit={canEdit} busy={busy} onChange={setSettings} />
        </TabsContent>
      </Tabs>

      {canEdit ? (
        // On a phone the header's Save is a long scroll away from the field being edited.
        <div className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 border-t border-border bg-background/95 p-3 backdrop-blur sm:hidden">
          <Button className="w-full" onClick={() => void save()} loading={saving} disabled={!dirty || blocked || busy}>
            {dirty ? tc('common.save') : tc('common.saved')}
          </Button>
        </div>
      ) : null}

      <PlaybookSheet funnelId={funnel.id} open={dialog === 'playbook'} unsaved={dirty} onOpenChange={(open) => setDialog(open ? 'playbook' : null)} />
      <TestTranscriptDialog funnel={funnel} open={dialog === 'test'} initialStageId={selected.id} onOpenChange={(open) => setDialog(open ? 'test' : null)} />
      <AgentNotAvailableDialog open={dialog === 'agent'} onOpenChange={(open) => setDialog(open ? 'agent' : null)} />
      <AddStageDialog
        funnel={funnel}
        open={dialog === 'add'}
        onOpenChange={(open) => setDialog(open ? 'add' : null)}
        onDone={(next, newId) => {
          accept(next);
          if (newId) onStage(newId);
        }}
      />
      <DeleteStageDialog
        funnel={funnel}
        stage={stages.find((s) => s.id === deleting) ?? null}
        onOpenChange={(open) => (open ? undefined : setDeleting(null))}
        onDone={(next) => {
          if (deleting) {
            setStageDrafts((drafts) => {
              const { [deleting]: _gone, ...rest } = drafts;
              return rest;
            });
          }
          setDeleting(null);
          accept(next);
          onStage(null);
        }}
      />
      <ConfirmDialog
        open={leaving}
        onOpenChange={setLeaving}
        title={t('leave.title')}
        description={t('leave.description')}
        confirmLabel={t('leave.confirm')}
        onConfirm={async () => onBack()}
      />
      <SetTypeDialog
        funnel={funnel}
        request={typing ? (stages.find((s) => s.id === typing.stageId) ? { stage: stages.find((s) => s.id === typing.stageId)!, type: typing.type } : null) : null}
        onOpenChange={(open) => (open ? undefined : setTyping(null))}
        onDone={(next) => {
          setTyping(null);
          accept(next);
        }}
      />
    </div>
  );
}

'use client';

import { addFunnelStage, deleteFunnelStage, updateFunnelStage, useApi } from '@portal/api-client';
import type { FunnelResponse, StageResponse } from '@portal/schemas';
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Textarea, toast } from '@portal/ui';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { swapBlock } from '@/src/dashboard/funnels-view';
import { errorMessage } from '@/src/lib/errors';

/** C6 "add": a new open stage after the last one. It needs what every open stage needs. */
export function AddStageDialog({ funnel, open, onOpenChange, onDone }: { funnel: FunnelResponse; open: boolean; onOpenChange: (open: boolean) => void; onDone: (funnel: FunnelResponse, stageId: string | null) => void }) {
  const t = useTranslations('dashboard.funnels.addStage');
  const tc = useTranslations();
  const api = useApi();
  const [name, setName] = React.useState('');
  const [goal, setGoal] = React.useState('');
  const [exit, setExit] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setName('');
    setGoal('');
    setExit('');
    setError(null);
  }, [open]);

  const ready = Boolean(name.trim() && goal.trim() && exit.trim());
  async function add() {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const before = new Set(funnel.stages.map((s) => s.id));
      const next = await addFunnelStage(api, { id: funnel.id }, { name: name.trim(), agent_goal: goal.trim(), exit_criterion: exit.trim() });
      toast.success(t('added'));
      onOpenChange(false);
      onDone(next, next.stages.find((s) => !before.has(s.id))?.id ?? null);
    } catch (e) {
      setError(errorMessage(e, tc));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent closeLabel={tc('common.close')}>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <Field id="add-stage-name" label={t('name')} required>
            <Input id="add-stage-name" value={name} maxLength={30} onChange={(e) => setName(e.target.value)} dir="auto" autoFocus />
          </Field>
          <Field id="add-stage-goal" label={t('goal')} description={t('goalHint')} required>
            <Textarea id="add-stage-goal" rows={2} value={goal} maxLength={400} onChange={(e) => setGoal(e.target.value)} dir="auto" />
          </Field>
          <Field id="add-stage-exit" label={t('exit')} description={t('exitHint')} required>
            <Textarea id="add-stage-exit" rows={2} value={exit} maxLength={400} onChange={(e) => setExit(e.target.value)} dir="auto" />
          </Field>
          {error ? <Alert variant="danger">{error}</Alert> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
              {tc('common.cancel')}
            </Button>
            <Button type="submit" loading={busy} disabled={busy || !ready}>
              {t('add')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * C6 "delete (only if empty; else move leads to…)": an empty stage is removed on
 * confirmation; one holding leads first asks which open stage takes them, and the move and
 * the removal happen together.
 */
export function DeleteStageDialog({ funnel, stage, onOpenChange, onDone }: { funnel: FunnelResponse; stage: StageResponse | null; onOpenChange: (open: boolean) => void; onDone: (funnel: FunnelResponse) => void }) {
  const t = useTranslations('dashboard.funnels.deleteStage');
  const tc = useTranslations();
  const api = useApi();
  const targets = funnel.stages.filter((s) => s.type === 'open' && s.id !== stage?.id);
  const [moveTo, setMoveTo] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const held = stage?.lead_count ?? 0;

  React.useEffect(() => {
    setMoveTo('');
    setError(null);
  }, [stage?.id]);

  async function remove() {
    if (!stage || busy || (held > 0 && !moveTo)) return;
    setBusy(true);
    setError(null);
    try {
      const next = await deleteFunnelStage(api, { id: funnel.id, stageId: stage.id }, held > 0 ? { move_to: moveTo } : undefined);
      toast.success(held > 0 ? t('movedAndDeleted', { n: held }) : t('deleted'));
      onOpenChange(false);
      onDone(next);
    } catch (e) {
      setError(errorMessage(e, tc));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={stage !== null} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent closeLabel={tc('common.close')}>
        <DialogHeader>
          <DialogTitle>{t('title', { name: stage?.name ?? '' })}</DialogTitle>
          <DialogDescription>{held > 0 ? t('withLeads', { n: held }) : t('empty')}</DialogDescription>
        </DialogHeader>
        {held > 0 ? (
          <Field id="delete-stage-move" label={t('moveTo')} description={t('moveHint')}>
            <Select value={moveTo} onValueChange={setMoveTo} disabled={busy}>
              <SelectTrigger id="delete-stage-move">
                <SelectValue placeholder={t('choose')} />
              </SelectTrigger>
              <SelectContent>
                {targets.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : null}
        <p className="text-sm text-muted-foreground">{t('republish')}</p>
        {error ? <Alert variant="danger">{error}</Alert> : null}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {tc('common.cancel')}
          </Button>
          <Button variant="danger" loading={busy} disabled={busy || (held > 0 && !moveTo)} onClick={() => void remove()}>
            {held > 0 ? t('confirmMove') : t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * C6 "set type (one won, one lost)": the stage takes over as the funnel's Won or Lost stage
 * and the one that was becomes an ordinary stage in its place. Refused by the API once
 * either has lead history; what this screen can already see is said before the button.
 */
export function SetTypeDialog({
  funnel,
  request,
  onOpenChange,
  onDone,
}: {
  funnel: FunnelResponse;
  request: { stage: StageResponse; type: 'won' | 'lost' } | null;
  onOpenChange: (open: boolean) => void;
  onDone: (funnel: FunnelResponse) => void;
}) {
  const t = useTranslations('dashboard.funnels.setType');
  const tc = useTranslations();
  const api = useApi();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const old = request ? funnel.stages.find((s) => s.type === request.type) : undefined;
  const block = request ? swapBlock(funnel, request.stage.id, request.type) : null;

  React.useEffect(() => setError(null), [request]);

  async function change() {
    if (!request || busy || block) return;
    setBusy(true);
    setError(null);
    try {
      const next = await updateFunnelStage(api, { id: funnel.id, stageId: request.stage.id }, { type: request.type });
      toast.success(t('changed'));
      onOpenChange(false);
      onDone(next);
    } catch (e) {
      setError(errorMessage(e, tc));
    } finally {
      setBusy(false);
    }
  }

  const names = { stage: request?.stage.name ?? '', old: old?.name ?? '' };
  return (
    <Dialog open={request !== null} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent closeLabel={tc('common.close')}>
        <DialogHeader>
          <DialogTitle>{request ? t(`title.${request.type}`, names) : ''}</DialogTitle>
          <DialogDescription>{t('description', names)}</DialogDescription>
        </DialogHeader>
        <ul className="flex list-disc flex-col gap-1 ps-5 text-sm text-muted-foreground">
          <li>{t('onlyUnused')}</li>
          <li>{t('nothingMoved')}</li>
        </ul>
        {block ? <Alert variant="warning">{t(`blocked.${block}`, names)}</Alert> : null}
        {error ? <Alert variant="danger">{error}</Alert> : null}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {tc('common.cancel')}
          </Button>
          <Button loading={busy} disabled={busy || block !== null} onClick={() => void change()}>
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

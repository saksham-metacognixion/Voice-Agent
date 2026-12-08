'use client';

import type { CaptureField, FunnelResponse, LeadLimits, StageResponse, StuckPlaybook, TimeRule } from '@portal/schemas';
import { stageKeyFor } from '@portal/schemas';
import { Alert, Button, Card, CardContent, CardHeader, CardTitle, Checkbox, Field, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch, TagInput, Textarea } from '@portal/ui';
import { Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { type BuilderRoom, type StageDraft, type StageDraftProblem, funnelFields, numberOrNull, orderedStages } from '@/src/dashboard/funnels-view';
import { NotRunningYet, StageTypeBadge } from './funnel-bits';

const FIELD_TYPES = ['text', 'number', 'bool', 'date', 'enum'] as const;
const CALL_BEHAVIOURS = ['auto_call', 'task', 'stop', 'handoff'] as const;
const STUCK_ACTIONS = ['none', 'retry_alternate', 'task', 'handoff', 'mark_lost'] as const;
const NONE = '__none__';

/**
 * C6 stage editor (CRM §5.4): every part of a stage, edited as a draft the builder's Save
 * sends. Nothing here calls the API; removing the stage and changing its type are the
 * builder's, because they act at once.
 */
export function StageEditor({
  funnel,
  stage,
  draft,
  problems,
  limits,
  room,
  otherFunnels,
  canEdit,
  busy,
  onChange,
  onSetType,
  onDelete,
}: {
  funnel: FunnelResponse;
  stage: StageResponse;
  draft: StageDraft;
  problems: StageDraftProblem[];
  limits: LeadLimits;
  room: BuilderRoom;
  otherFunnels: FunnelResponse[];
  canEdit: boolean;
  busy: boolean;
  onChange: (draft: StageDraft) => void;
  onSetType: (type: 'won' | 'lost') => void;
  onDelete: () => void;
}) {
  const t = useTranslations('dashboard.funnels.stage');
  const tc = useTranslations();
  const id = (name: string) => `stage-${stage.id}-${name}`;
  const off = !canEdit || busy;
  const set = <K extends keyof StageDraft>(key: K, value: StageDraft[K]) => onChange({ ...draft, [key]: value });
  const missing = (p: StageDraftProblem) => (problems.includes(p) ? t(`problems.${p}`) : undefined);
  const isOpen = stage.type === 'open';

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader className="gap-1">
          <CardTitle className="flex min-w-0 items-center gap-2">
            <span dir="auto" className="truncate">
              {draft.name || stage.name}
            </span>
            <StageTypeBadge type={stage.type} />
          </CardTitle>
          <p className="text-xs text-muted-foreground">{t('key', { key: stage.key })}</p>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field id={id('name')} label={t('name')} error={missing('name')} required>
            <Input id={id('name')} value={draft.name} maxLength={30} disabled={off} dir="auto" onChange={(e) => set('name', e.target.value)} />
          </Field>
          <Field id={id('description')} label={t('description')} optional optionalLabel={tc('common.optional')}>
            <Input id={id('description')} value={draft.description ?? ''} maxLength={200} disabled={off} dir="auto" onChange={(e) => set('description', e.target.value)} />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('agent.title')}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4">
          {isOpen ? null : <p className="text-sm text-muted-foreground">{t('agent.terminalHint')}</p>}
          <Field id={id('goal')} label={t('agent.goal')} description={t('agent.goalHint')} error={missing('agent_goal')} required={isOpen}>
            <Textarea id={id('goal')} rows={2} value={draft.agent_goal ?? ''} maxLength={400} disabled={off} dir="auto" onChange={(e) => set('agent_goal', e.target.value)} />
          </Field>
          <Field id={id('exit')} label={t('agent.exit')} description={t('agent.exitHint')} error={missing('exit_criterion')} required={isOpen}>
            <Textarea id={id('exit')} rows={2} value={draft.exit_criterion ?? ''} maxLength={400} disabled={off} dir="auto" onChange={(e) => set('exit_criterion', e.target.value)} />
          </Field>
          <Field id={id('mustnot')} label={t('agent.mustNot')} description={t('agent.mustNotHint')} optional optionalLabel={tc('common.optional')}>
            <Textarea id={id('mustnot')} rows={2} value={draft.must_not ?? ''} maxLength={300} disabled={off} dir="auto" onChange={(e) => set('must_not', e.target.value)} />
          </Field>
        </CardContent>
      </Card>

      <CaptureFieldsCard stageId={stage.id} fields={draft.capture_fields} original={stage.capture_fields} room={room} problem={missing('capture_fields')} off={off} canEdit={canEdit} onChange={(fields) => set('capture_fields', fields)} />

      {isOpen ? (
        <Card>
          <CardHeader>
            <CardTitle>{t('calling.title')}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <Field id={id('behaviour')} label={t('calling.behaviour')} description={t(`calling.behaviourHint.${draft.call_behaviour}`)} className="sm:max-w-md">
              <Select value={draft.call_behaviour} onValueChange={(v) => set('call_behaviour', v as StageDraft['call_behaviour'])} disabled={off}>
                <SelectTrigger id={id('behaviour')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CALL_BEHAVIOURS.map((b) => (
                    <SelectItem key={b} value={b} disabled={b === 'handoff' && !limits.handoff_rules && stage.call_behaviour !== 'handoff'}>
                      {t(`calling.behaviours.${b}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {draft.call_behaviour === 'handoff' ? <NotRunningYet /> : null}
            {draft.call_behaviour === 'task' ? (
              <Field id={id('task')} label={t('calling.task')} description={t('calling.taskHint')}>
                <Input id={id('task')} value={draft.task_template ?? ''} maxLength={200} disabled={off} dir="auto" onChange={(e) => set('task_template', e.target.value)} />
              </Field>
            ) : null}
            <CadenceFields id={id('cadence')} value={draft.cadence_override ?? null} off={off} onChange={(v) => set('cadence_override', v)} />
          </CardContent>
        </Card>
      ) : null}

      {isOpen ? (
        <Card>
          <CardHeader>
            <CardTitle>{t('stuck.title')}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <p className="text-sm text-muted-foreground">{t('stuck.intro', { touches: funnel.stuck_touches, days: funnel.stuck_days })}</p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field id={id('touches')} label={t('stuck.touches')} description={t('stuck.blankDefault', { n: funnel.stuck_touches })}>
                <Input id={id('touches')} inputMode="numeric" value={draft.stuck_touches ?? ''} disabled={off} onChange={(e) => set('stuck_touches', numberOrNull(e.target.value, 1, 20, draft.stuck_touches ?? null))} />
              </Field>
              <Field id={id('days')} label={t('stuck.days')} description={t('stuck.blankDefault', { n: funnel.stuck_days })}>
                <Input id={id('days')} inputMode="numeric" value={draft.stuck_days ?? ''} disabled={off} onChange={(e) => set('stuck_days', numberOrNull(e.target.value, 1, 365, draft.stuck_days ?? null))} />
              </Field>
            </div>
            <StuckPlaybookFields id={id('playbook')} value={draft.stuck_playbook ?? null} stored={stage.stuck_playbook ?? null} limits={limits} otherFunnels={otherFunnels} off={off} onChange={(v) => set('stuck_playbook', v)} />
          </CardContent>
        </Card>
      ) : null}

      {isOpen ? (
        <Card>
          <CardHeader>
            <CardTitle>{t('time.title')}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <TimeRuleFields id={id('time')} funnel={funnel} stageKey={stage.key} value={draft.time_rule ?? null} stored={stage.time_rule ?? null} allowed={limits.time_rules} problem={missing('time_rule')} off={off} onChange={(v) => set('time_rule', v)} />
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>{t('alerts.title')}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field id={id('alert')} label={t('alerts.onEntry')} description={t('alerts.onEntryHint')}>
            <Switch id={id('alert')} checked={draft.alert_on_entry} disabled={off} onCheckedChange={(v) => set('alert_on_entry', v)} />
          </Field>
          {isOpen ? (
            <Field id={id('sla')} label={t('alerts.sla')} description={t('alerts.slaHint')} optional optionalLabel={tc('common.optional')}>
              <Input id={id('sla')} inputMode="numeric" value={draft.sla_days ?? ''} disabled={off} onChange={(e) => set('sla_days', numberOrNull(e.target.value, 1, 365, draft.sla_days ?? null))} />
            </Field>
          ) : null}
        </CardContent>
      </Card>

      {canEdit && isOpen ? (
        <Card>
          <CardHeader>
            <CardTitle>{t('danger.title')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">{t('danger.typeHint')}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => onSetType('won')} disabled={busy}>
                {t('danger.makeWon')}
              </Button>
              <Button variant="outline" onClick={() => onSetType('lost')} disabled={busy}>
                {t('danger.makeLost')}
              </Button>
              <Button variant="danger-outline" onClick={onDelete} disabled={busy}>
                <Trash2 /> {t('danger.delete')}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

function CaptureFieldsCard({
  stageId,
  fields,
  original,
  room,
  problem,
  off,
  canEdit,
  onChange,
}: {
  stageId: string;
  fields: CaptureField[];
  original: CaptureField[];
  room: BuilderRoom;
  problem?: string;
  off: boolean;
  canEdit: boolean;
  onChange: (fields: CaptureField[]) => void;
}) {
  const t = useTranslations('dashboard.funnels.stage.fields');
  const tc = useTranslations();
  const [name, setName] = React.useState('');
  // Room is the saved funnel's count plus what this draft adds on top of it.
  const added = fields.filter((f) => !original.some((o) => o.key === f.key)).length;
  const full = room.fields.used + added >= room.fields.max;
  const update = (index: number, patch: Partial<CaptureField>) => onChange(fields.map((f, i) => (i === index ? { ...f, ...patch } : f)));

  function add() {
    const label = name.trim();
    if (!label || full) return;
    const key = stageKeyFor(label, new Set(fields.map((f) => f.key)));
    onChange([...fields, { key, type: 'text', description: label, required_to_exit: false }]);
    setName('');
  }

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-3">
        <CardTitle>{t('title')}</CardTitle>
        <span className="shrink-0 text-xs text-muted-foreground">{t('used', { used: room.fields.used + added, max: room.fields.max })}</span>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
        {fields.length === 0 ? <p className="text-sm text-muted-foreground">{t('empty')}</p> : null}
        <ul className="flex flex-col gap-3">
          {fields.map((field, index) => {
            const fid = `field-${stageId}-${field.key}`;
            return (
              <li key={field.key} className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-start">
                <Field id={`${fid}-description`} label={t('what')} description={t('keyLine', { key: field.key })}>
                  <Input id={`${fid}-description`} value={field.description} maxLength={200} disabled={off} dir="auto" onChange={(e) => update(index, { description: e.target.value })} />
                </Field>
                <Field id={`${fid}-type`} label={t('type')}>
                  <Select
                    value={field.type}
                    onValueChange={(v) => update(index, { type: v as CaptureField['type'], enum: v === 'enum' ? (field.enum ?? []) : undefined })}
                    disabled={off}
                  >
                    <SelectTrigger id={`${fid}-type`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {FIELD_TYPES.map((type) => (
                        <SelectItem key={type} value={type}>
                          {t(`types.${type}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                {canEdit ? (
                  <Button variant="ghost" size="icon" className="max-sm:size-11 sm:mt-6" aria-label={t('remove', { key: field.key })} disabled={off} onClick={() => onChange(fields.filter((_, i) => i !== index))}>
                    <Trash2 />
                  </Button>
                ) : null}
                {field.type === 'enum' ? (
                  <Field id={`${fid}-choices`} label={t('choices')} description={t('choicesHint')} className="sm:col-span-3">
                    <TagInput id={`${fid}-choices`} value={field.enum ?? []} onChange={(next) => update(index, { enum: next })} maxLength={60} max={20} disabled={off} removeLabel={tc('common.remove')} />
                  </Field>
                ) : null}
                <div className="flex min-h-11 items-center gap-2 sm:col-span-3">
                  <Checkbox id={`${fid}-required`} checked={field.required_to_exit} disabled={off} onCheckedChange={(v) => update(index, { required_to_exit: v === true })} />
                  <Label htmlFor={`${fid}-required`} className="text-sm font-normal">
                    {t('required')}
                  </Label>
                </div>
              </li>
            );
          })}
        </ul>
        {problem ? <Alert variant="danger">{problem}</Alert> : null}
        {canEdit ? (
          <form
            className="flex flex-col gap-2 sm:flex-row sm:items-end"
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <Field id={`field-${stageId}-new`} label={t('add')} description={full ? t('full', { max: room.fields.max }) : t('addHint')} className="flex-1">
              <Input id={`field-${stageId}-new`} value={name} maxLength={60} disabled={off || full} dir="auto" onChange={(e) => setName(e.target.value)} />
            </Field>
            <Button type="submit" variant="outline" disabled={off || full || !name.trim()} className="sm:mb-6">
              <Plus /> {t('addButton')}
            </Button>
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}

type CadenceValue = NonNullable<StageDraft['cadence_override']>;

/** The stage's own retry schedule (CRM §5.4), or none: the list's schedule applies. */
function CadenceFields({ id, value, off, onChange }: { id: string; value: CadenceValue | null; off: boolean; onChange: (value: CadenceValue | null) => void }) {
  const t = useTranslations('dashboard.funnels.stage.cadence');
  const steps = value?.retries ?? [];
  const setStep = (index: number, step: CadenceValue['retries'][number]) => value && onChange({ ...value, retries: steps.map((s, i) => (i === index ? step : s)) });
  return (
    <div className="flex flex-col gap-3">
      <Field id={`${id}-on`} label={t('own')} description={t('ownHint')}>
        <Switch id={`${id}-on`} checked={value !== null} disabled={off} onCheckedChange={(on) => onChange(on ? { retries: [60, 'next_morning'], max_attempts: 3 } : null)} />
      </Field>
      {value ? (
        <div className="flex flex-col gap-3 rounded-lg border border-border p-3">
          <Field id={`${id}-max`} label={t('maxAttempts')} className="sm:max-w-40">
            <Input id={`${id}-max`} inputMode="numeric" value={value.max_attempts} disabled={off} onChange={(e) => onChange({ ...value, max_attempts: numberOrNull(e.target.value, 1, 10, value.max_attempts) ?? value.max_attempts })} />
          </Field>
          <ol className="flex flex-col gap-2">
            {steps.map((step, index) => (
              <li key={index} className="flex flex-wrap items-end gap-2">
                <Field id={`${id}-step-${index}`} label={t('retry', { n: index + 1 })} className="w-44">
                  <Select value={step === 'next_morning' ? 'next_morning' : 'minutes'} onValueChange={(v) => setStep(index, v === 'next_morning' ? 'next_morning' : 60)} disabled={off}>
                    <SelectTrigger id={`${id}-step-${index}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="minutes">{t('afterMinutes')}</SelectItem>
                      <SelectItem value="next_morning">{t('nextMorning')}</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                {step !== 'next_morning' ? (
                  <Field id={`${id}-minutes-${index}`} label={t('minutes')} className="w-28">
                    <Input id={`${id}-minutes-${index}`} inputMode="numeric" value={step} disabled={off} onChange={(e) => setStep(index, numberOrNull(e.target.value, 1, 43_200, step) ?? step)} />
                  </Field>
                ) : null}
                <Button variant="ghost" size="icon" className="max-sm:size-11" aria-label={t('removeRetry', { n: index + 1 })} disabled={off} onClick={() => onChange({ ...value, retries: steps.filter((_, i) => i !== index) })}>
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ol>
          {steps.length < 9 ? (
            <Button variant="outline" size="sm" className="self-start" disabled={off} onClick={() => onChange({ ...value, retries: [...steps, 60] })}>
              <Plus /> {t('addRetry')}
            </Button>
          ) : null}
          <p className="text-xs text-muted-foreground">{t('note')}</p>
        </div>
      ) : null}
    </div>
  );
}

/** What happens once to a lead that gets stuck at this stage (CRM §5.7). */
function StuckPlaybookFields({
  id,
  value,
  stored,
  limits,
  otherFunnels,
  off,
  onChange,
}: {
  id: string;
  value: StuckPlaybook | null;
  stored: StuckPlaybook | null;
  limits: LeadLimits;
  otherFunnels: FunnelResponse[];
  off: boolean;
  onChange: (value: StuckPlaybook | null) => void;
}) {
  const t = useTranslations('dashboard.funnels.stage.stuck');
  const action = value?.action ?? 'none';
  const patch = (next: Partial<StuckPlaybook>) => onChange({ action, ...value, ...next });
  return (
    <div className="flex flex-col gap-4">
      <Field id={`${id}-action`} label={t('action')} description={t(`actionHint.${action}`)} className="sm:max-w-md">
        <Select value={action} onValueChange={(v) => (v === 'none' ? onChange(null) : patch({ action: v as StuckPlaybook['action'] }))} disabled={off}>
          <SelectTrigger id={`${id}-action`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STUCK_ACTIONS.map((a) => (
              <SelectItem key={a} value={a} disabled={a === 'handoff' && !limits.handoff_rules && stored?.action !== 'handoff'}>
                {t(`actions.${a}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      {action === 'retry_alternate' ? (
        <Field id={`${id}-approach`} label={t('approach')} description={t('approachHint')}>
          <Input id={`${id}-approach`} value={value?.alternate_approach ?? ''} maxLength={200} disabled={off} dir="auto" onChange={(e) => patch({ alternate_approach: e.target.value })} />
        </Field>
      ) : null}
      {action === 'task' ? (
        <Field id={`${id}-task`} label={t('task')} description={t('taskHint')}>
          <Input id={`${id}-task`} value={value?.task_template ?? ''} maxLength={200} disabled={off} dir="auto" onChange={(e) => patch({ task_template: e.target.value })} />
        </Field>
      ) : null}
      {action === 'handoff' ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id={`${id}-funnel`} label={t('toFunnel')} description={otherFunnels.length ? undefined : t('noOtherFunnel')}>
              <Select value={value?.handoff_funnel_id ?? NONE} onValueChange={(v) => patch({ handoff_funnel_id: v === NONE ? null : v })} disabled={off || otherFunnels.length === 0}>
                <SelectTrigger id={`${id}-funnel`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>{t('choose')}</SelectItem>
                  {otherFunnels.map((f) => (
                    <SelectItem key={f.id} value={f.id}>
                      {f.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field id={`${id}-after`} label={t('afterDays')}>
              <Input id={`${id}-after`} inputMode="numeric" value={value?.after_days ?? ''} disabled={off} onChange={(e) => patch({ after_days: numberOrNull(e.target.value, 0, 365, value?.after_days ?? null) })} />
            </Field>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** "After {field} + X hours, unless the lead moved on: create a task, or move to a stage" (CRM §5.4). */
function TimeRuleFields({
  id,
  funnel,
  stageKey,
  value,
  stored,
  allowed,
  problem,
  off,
  onChange,
}: {
  id: string;
  funnel: FunnelResponse;
  stageKey: string;
  value: TimeRule | null;
  stored: TimeRule | null;
  allowed: boolean;
  problem?: string;
  off: boolean;
  onChange: (value: TimeRule | null) => void;
}) {
  const t = useTranslations('dashboard.funnels.stage.time');
  const fields = funnelFields(funnel);
  // A clock moves a lead between open stages only (ADR 0053 §15); a stored Won or Lost target stays visible.
  const targets = orderedStages(funnel).filter((s) => s.key !== stageKey && (s.type === 'open' || s.key === stored?.to_stage_key));
  // A plan without time rules keeps one it already stored, and may only switch it off.
  const locked = !allowed && stored === null;
  return (
    <>
      <Field id={`${id}-on`} label={t('on')} description={locked ? t('notInPlan') : t('onHint')}>
        <Switch
          id={`${id}-on`}
          checked={value !== null}
          disabled={off || locked || (value === null && fields.length === 0)}
          onCheckedChange={(on) => onChange(on ? { field: fields[0]?.key ?? '', after_hours: 24, action: 'task', task_template: '' } : null)}
        />
      </Field>
      {value === null && fields.length === 0 && !locked ? <p className="text-sm text-muted-foreground">{t('needsField')}</p> : null}
      {value ? (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field id={`${id}-field`} label={t('field')}>
              <Select value={value.field} onValueChange={(v) => onChange({ ...value, field: v })} disabled={off}>
                <SelectTrigger id={`${id}-field`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {!fields.some((f) => f.key === value.field) && value.field ? <SelectItem value={value.field}>{value.field}</SelectItem> : null}
                  {fields.map((f) => (
                    <SelectItem key={f.key} value={f.key}>
                      {f.key}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field id={`${id}-hours`} label={t('hours')}>
              <Input id={`${id}-hours`} inputMode="numeric" value={value.after_hours} disabled={off} onChange={(e) => onChange({ ...value, after_hours: numberOrNull(e.target.value, 0, 2160, value.after_hours) ?? value.after_hours })} />
            </Field>
            <Field id={`${id}-action`} label={t('then')}>
              <Select value={value.action} onValueChange={(v) => onChange({ ...value, action: v as TimeRule['action'] })} disabled={off}>
                <SelectTrigger id={`${id}-action`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="task">{t('actions.task')}</SelectItem>
                  <SelectItem value="move">{t('actions.move')}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
          {value.action === 'task' ? (
            <Field id={`${id}-task`} label={t('task')} error={problem}>
              <Input id={`${id}-task`} value={value.task_template ?? ''} maxLength={200} disabled={off} dir="auto" onChange={(e) => onChange({ ...value, task_template: e.target.value })} />
            </Field>
          ) : (
            <Field id={`${id}-stage`} label={t('toStage')} error={problem} className="sm:max-w-md">
              <Select value={value.to_stage_key ?? NONE} onValueChange={(v) => onChange({ ...value, to_stage_key: v === NONE ? null : v })} disabled={off}>
                <SelectTrigger id={`${id}-stage`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>{t('choose')}</SelectItem>
                  {targets.map((s) => (
                    <SelectItem key={s.key} value={s.key}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
        </>
      ) : null}
    </>
  );
}

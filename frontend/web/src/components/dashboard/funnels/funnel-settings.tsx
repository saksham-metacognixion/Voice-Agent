'use client';

import type { FunnelHandoffRule, FunnelResponse, LeadLimits, LostReason } from '@portal/schemas';
import { lostReason } from '@portal/schemas';
import { Button, Card, CardContent, CardHeader, CardTitle, Checkbox, Field, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider, Switch } from '@portal/ui';
import { Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { type SettingsDraft, numberOrNull, orderedStages } from '@/src/dashboard/funnels-view';
import { NotRunningYet } from './funnel-bits';

const DUPLICATE_POLICIES = ['skip', 'update_empty', 'overwrite', 'new_if_closed'] as const;
/** `unreachable` and `dnc` end a lead for good: nothing is handed off from them (CRM §5.8). */
const HANDOFF_REASONS = lostReason.options.filter((r) => r !== 'unreachable' && r !== 'dnc');
const NONE = '__none__';

/**
 * C6 funnel settings (CRM §10): entry lists, inbound-call creation, entry stage, the
 * auto-apply threshold, stuck defaults, hand-off rules and the duplicate policy. A draft the
 * builder's Save sends.
 */
export function FunnelSettings({
  funnel,
  draft,
  limits,
  otherFunnels,
  canEdit,
  busy,
  onChange,
}: {
  funnel: FunnelResponse;
  draft: SettingsDraft;
  limits: LeadLimits;
  otherFunnels: FunnelResponse[];
  canEdit: boolean;
  busy: boolean;
  onChange: (draft: SettingsDraft) => void;
}) {
  const t = useTranslations('dashboard.funnels.settings');
  const tc = useTranslations();
  const off = !canEdit || busy;
  const set = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => onChange({ ...draft, [key]: value });
  const stages = orderedStages(funnel);
  const open = stages.filter((s) => s.type === 'open');
  const percent = Math.round(draft.auto_apply_threshold * 100);

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>{t('basics')}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field id="funnel-set-name" label={t('name')} required error={draft.name.trim() ? undefined : t('nameMissing')}>
            <Input id="funnel-set-name" value={draft.name} maxLength={60} disabled={off} dir="auto" onChange={(e) => set('name', e.target.value)} />
          </Field>
          <Field id="funnel-set-description" label={t('description')} optional optionalLabel={tc('common.optional')}>
            <Input id="funnel-set-description" value={draft.description ?? ''} maxLength={300} disabled={off} dir="auto" onChange={(e) => set('description', e.target.value)} />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('entry.title')}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">{t('entry.lists')}</span>
            <span className="text-sm text-muted-foreground">{funnel.list_count > 0 ? t('entry.listsCount', { n: funnel.list_count }) : t('entry.listsNone')}</span>
          </div>
          <Field id="funnel-set-inbound" label={t('entry.inbound')} description={t('entry.inboundHint')}>
            <Switch id="funnel-set-inbound" checked={draft.create_from_inbound} disabled={off} onCheckedChange={(v) => set('create_from_inbound', v)} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="funnel-set-entry" label={t('entry.stage')} description={t('entry.stageHint')}>
              <Select value={draft.entry_stage_id ?? open[0]?.id ?? ''} onValueChange={(v) => set('entry_stage_id', v)} disabled={off}>
                <SelectTrigger id="funnel-set-entry">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {open.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field id="funnel-set-duplicates" label={t('duplicates.label')} description={t(`duplicates.hint.${draft.duplicate_policy}`)}>
              <Select value={draft.duplicate_policy} onValueChange={(v) => set('duplicate_policy', v as SettingsDraft['duplicate_policy'])} disabled={off}>
                <SelectTrigger id="funnel-set-duplicates">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DUPLICATE_POLICIES.map((p) => (
                    <SelectItem key={p} value={p}>
                      {t(`duplicates.options.${p}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t('movement.title')}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4">
          <Field id="funnel-set-threshold" label={t('movement.threshold', { pct: percent })} description={t('movement.thresholdHint')} className="sm:max-w-md">
            <Slider id="funnel-set-threshold" aria-label={t('movement.thresholdAria')} min={0} max={100} step={5} value={[percent]} disabled={off} onValueChange={([v]) => set('auto_apply_threshold', (v ?? percent) / 100)} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="funnel-set-touches" label={t('movement.stuckTouches')} description={t('movement.stuckTouchesHint')}>
              <Input id="funnel-set-touches" inputMode="numeric" value={draft.stuck_touches} disabled={off} onChange={(e) => set('stuck_touches', numberOrNull(e.target.value, 1, 20, draft.stuck_touches) ?? draft.stuck_touches)} />
            </Field>
            <Field id="funnel-set-days" label={t('movement.stuckDays')} description={t('movement.stuckDaysHint')}>
              <Input id="funnel-set-days" inputMode="numeric" value={draft.stuck_days} disabled={off} onChange={(e) => set('stuck_days', numberOrNull(e.target.value, 1, 365, draft.stuck_days) ?? draft.stuck_days)} />
            </Field>
          </div>
        </CardContent>
      </Card>

      <HandoffRules funnel={funnel} rules={draft.handoff_rules} allowed={limits.handoff_rules} otherFunnels={otherFunnels} off={off} canEdit={canEdit} onChange={(rules) => set('handoff_rules', rules)} />
    </div>
  );
}

/** "From a terminal stage → funnel, after N days, filtered by lost reason" (CRM §5.8). */
function HandoffRules({
  funnel,
  rules,
  allowed,
  otherFunnels,
  off,
  canEdit,
  onChange,
}: {
  funnel: FunnelResponse;
  rules: FunnelHandoffRule[];
  allowed: boolean;
  otherFunnels: FunnelResponse[];
  off: boolean;
  canEdit: boolean;
  onChange: (rules: FunnelHandoffRule[]) => void;
}) {
  const t = useTranslations('dashboard.funnels.settings.handoff');
  const tr = useTranslations('dashboard.funnels.lostReasons');
  const terminal = funnel.stages.filter((s) => s.type !== 'open');
  const update = (index: number, patch: Partial<FunnelHandoffRule>) => onChange(rules.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  // A plan without hand-offs keeps the rules it stored and may remove them, never add or change one.
  const locked = off || !allowed;
  const canAdd = canEdit && allowed && otherFunnels.length > 0 && rules.length < 10;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
        {rules.length > 0 || allowed ? <NotRunningYet what="handoff" /> : null}
        {!allowed ? <p className="text-sm text-muted-foreground">{t('notInPlan')}</p> : null}
        {allowed && otherFunnels.length === 0 ? <p className="text-sm text-muted-foreground">{t('needsFunnel')}</p> : null}
        <ul className="flex flex-col gap-3">
          {rules.map((rule, index) => {
            const from = terminal.find((s) => s.id === rule.from_stage_id);
            const target = otherFunnels.find((f) => f.id === rule.to_funnel_id);
            const rid = `handoff-${index}`;
            return (
              <li key={index} className="flex flex-col gap-3 rounded-lg border border-border p-3">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <Field id={`${rid}-from`} label={t('from')}>
                    <Select value={rule.from_stage_id} onValueChange={(v) => update(index, { from_stage_id: v, lost_reasons: [] })} disabled={locked}>
                      <SelectTrigger id={`${rid}-from`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {terminal.map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            {s.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field id={`${rid}-days`} label={t('afterDays')}>
                    <Input id={`${rid}-days`} inputMode="numeric" value={rule.after_days} disabled={locked} onChange={(e) => update(index, { after_days: numberOrNull(e.target.value, 0, 365, rule.after_days) ?? rule.after_days })} />
                  </Field>
                  <Field id={`${rid}-funnel`} label={t('toFunnel')}>
                    <Select value={rule.to_funnel_id} onValueChange={(v) => update(index, { to_funnel_id: v, to_stage_id: null })} disabled={locked}>
                      <SelectTrigger id={`${rid}-funnel`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {!target ? <SelectItem value={rule.to_funnel_id}>{t('unknownFunnel')}</SelectItem> : null}
                        {otherFunnels.map((f) => (
                          <SelectItem key={f.id} value={f.id}>
                            {f.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field id={`${rid}-stage`} label={t('toStage')}>
                    <Select value={rule.to_stage_id ?? NONE} onValueChange={(v) => update(index, { to_stage_id: v === NONE ? null : v })} disabled={locked || !target}>
                      <SelectTrigger id={`${rid}-stage`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={NONE}>{t('entryStage')}</SelectItem>
                        {(target?.stages ?? [])
                          .filter((s) => s.type === 'open')
                          .map((s) => (
                            <SelectItem key={s.id} value={s.id}>
                              {s.name}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
                {from?.type === 'lost' ? (
                  <fieldset className="flex flex-col gap-2">
                    <legend className="text-sm font-medium">{t('reasons')}</legend>
                    <p className="text-xs text-muted-foreground">{t('reasonsHint')}</p>
                    <div className="flex flex-wrap gap-x-5 gap-y-1">
                      {HANDOFF_REASONS.map((reason) => {
                        const cid = `${rid}-reason-${reason}`;
                        const on = rule.lost_reasons.includes(reason);
                        return (
                          <span key={reason} className="flex min-h-11 items-center gap-2 sm:min-h-8">
                            <Checkbox
                              id={cid}
                              checked={on}
                              disabled={locked}
                              onCheckedChange={(v) => update(index, { lost_reasons: (v === true ? [...rule.lost_reasons, reason] : rule.lost_reasons.filter((r) => r !== reason)) as LostReason[] })}
                            />
                            <Label htmlFor={cid} className="text-sm font-normal">
                              {tr(reason)}
                            </Label>
                          </span>
                        );
                      })}
                    </div>
                  </fieldset>
                ) : null}
                {canEdit ? (
                  <Button variant="ghost" size="sm" className="self-start max-sm:min-h-11" disabled={off} onClick={() => onChange(rules.filter((_, i) => i !== index))}>
                    <Trash2 /> {t('remove')}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
        {canAdd ? (
          <Button
            variant="outline"
            className="self-start"
            disabled={off}
            onClick={() => onChange([...rules, { from_stage_id: (terminal.find((s) => s.type === 'lost') ?? terminal[0]!).id, lost_reasons: [], after_days: 60, to_funnel_id: otherFunnels[0]!.id, to_stage_id: null }])}
          >
            <Plus /> {t('add')}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

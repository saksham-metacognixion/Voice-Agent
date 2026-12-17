'use client';

import { confirmLeadConsentSuggestion, recordLeadConsent, rejectLeadConsentSuggestion, useApi, useGetLead, withdrawLeadConsent } from '@portal/api-client';
import type { LeadSummary } from '@portal/schemas';
import { LEAD_CONSENT_EVIDENCE_MAX } from '@portal/schemas';
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  toast,
} from '@portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { track } from '@/src/analytics/posthog';
import { Lines, LoadError } from '@/src/components/dashboard/query-states';
import { CONSENT_SOURCES, type ConsentForm, type ConsentProblem, type TypedConsentSource, consentAction, consentGivenAt, consentProblems, dateInputValue, hasCallingConsent, leadName } from '@/src/dashboard/leads-view';
import { errorMessage } from '@/src/lib/errors';
import { formatDate, formatDateTime } from '@/src/lib/format';
import { callPath } from '@/src/routes';

type Step = 'review' | 'view' | 'record' | 'remove';
type Sent = 'recorded' | 'removed' | 'confirmed' | 'rejected';

const STEP_OF = { review: 'review', manage: 'view', record: 'record' } as const;
const EVENT_OF = { recorded: 'lead_consent_recorded', removed: 'lead_consent_removed', confirmed: 'lead_consent_suggestion_confirmed', rejected: 'lead_consent_suggestion_rejected' } as const;
const TOAST_OF = { recorded: 'recordedToast', removed: 'removedToast', confirmed: 'recordedToast', rejected: 'rejectedToast' } as const;

const FIELD_OF: Record<ConsentProblem, keyof ConsentForm> = { givenBy: 'givenBy', date: 'date', future: 'date', source: 'source', evidence: 'evidence', evidenceLong: 'evidence' };

/**
 * Calling consent for one lead. With none on record it is the form (who agreed, when, how,
 * what they agreed to). With consent on record it shows the record, and offers a new one or
 * its removal. When a call of ours heard the person agree, it opens on that suggestion: the
 * words, the call, and Confirm or "Not consent". Nothing is recorded until a member confirms.
 * Consent is this lead's alone, and recording it starts no call.
 */
export function LeadConsentDialog({ lead, onClose }: { lead: LeadSummary | null; onClose: () => void }) {
  const tc = useTranslations();
  const [busy, setBusy] = React.useState(false);
  return (
    <Dialog open={lead !== null} onOpenChange={(next) => (next || busy ? undefined : onClose())}>
      <DialogContent closeLabel={tc('common.close')} className="sm:max-w-lg">
        {lead ? <Body key={lead.id} lead={lead} onClose={onClose} busy={busy} setBusy={setBusy} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function Body({ lead, onClose, busy, setBusy }: { lead: LeadSummary; onClose: () => void; busy: boolean; setBusy: (busy: boolean) => void }) {
  const t = useTranslations('dashboard.leads.consent');
  const tc = useTranslations();
  const api = useApi();
  const queryClient = useQueryClient();
  const name = leadName(lead.contact);
  const [step, setStep] = React.useState<Step>(STEP_OF[consentAction(lead)]);
  const [form, setForm] = React.useState<ConsentForm>(() => ({ givenBy: name ?? '', date: dateInputValue(new Date()), source: '', evidence: '' }));
  const [reason, setReason] = React.useState('');
  const [tried, setTried] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const problems = consentProblems(form, new Date());
  const problemFor = (field: keyof ConsentForm): string | undefined => {
    const problem = tried ? problems.find((p) => FIELD_OF[p] === field) : undefined;
    return problem ? t(`problems.${problem}`, { max: LEAD_CONSENT_EVIDENCE_MAX }) : undefined;
  };
  const set = <K extends keyof ConsentForm>(key: K, value: ConsentForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  async function send(kind: Sent, run: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await run();
      track(EVENT_OF[kind], kind === 'recorded' ? { source: form.source } : {});
      await Promise.all([queryClient.invalidateQueries({ queryKey: ['listLeads'] }), queryClient.invalidateQueries({ queryKey: ['getLead'] })]);
      toast.success(t(TOAST_OF[kind]));
      onClose();
    } catch (e) {
      // A suggestion someone else settled, or that a withdrawal ended: the list is stale too.
      void queryClient.invalidateQueries({ queryKey: ['listLeads'] });
      void queryClient.invalidateQueries({ queryKey: ['getLead'] });
      setError(errorMessage(e, tc));
    } finally {
      setBusy(false);
    }
  }

  function record() {
    setTried(true);
    if (problems.length > 0 || form.source === '') return;
    const source: TypedConsentSource = form.source;
    void send('recorded', () =>
      recordLeadConsent(api, { id: lead.id }, { source, given_by: form.givenBy.trim(), given_at: consentGivenAt(form.date, new Date()), evidence: form.evidence.trim() }),
    );
  }

  if (step === 'review')
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t('reviewTitle')}</DialogTitle>
          <DialogDescription>{name ? t.rich('reviewBody', { name, b: (chunks) => <span dir="auto">{chunks}</span> }) : t('reviewBodyNoName')}</DialogDescription>
        </DialogHeader>
        <SuggestionOnRecord
          leadId={lead.id}
          busy={busy}
          error={error}
          onConfirm={(id) => void send('confirmed', () => confirmLeadConsentSuggestion(api, { id: lead.id, suggestionId: id }))}
          onReject={(id) => void send('rejected', () => rejectLeadConsentSuggestion(api, { id: lead.id, suggestionId: id }, {}))}
          onByHand={() => {
            setError(null);
            setStep('record');
          }}
        />
      </>
    );

  if (step === 'view')
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t('viewTitle')}</DialogTitle>
          <DialogDescription>{name ? t.rich('viewBody', { name, b: (chunks) => <span dir="auto">{chunks}</span> }) : t('viewBodyNoName')}</DialogDescription>
        </DialogHeader>
        <ConsentOnRecord leadId={lead.id} />
        <DialogFooter>
          <Button type="button" variant="danger-outline" onClick={() => setStep('remove')}>
            {t('remove')}
          </Button>
          <Button type="button" variant="outline" onClick={() => setStep('record')}>
            {t('recordNew')}
          </Button>
        </DialogFooter>
      </>
    );

  if (step === 'remove')
    return (
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void send('removed', () => withdrawLeadConsent(api, { id: lead.id }, reason.trim() ? { reason: reason.trim() } : {}));
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('removeTitle')}</DialogTitle>
          <DialogDescription>{t('removeBody')}</DialogDescription>
        </DialogHeader>
        <Field id="consent-remove-reason" label={t('reason')} optional>
          <Textarea id="consent-remove-reason" value={reason} maxLength={LEAD_CONSENT_EVIDENCE_MAX} rows={2} dir="auto" onChange={(e) => setReason(e.target.value)} />
        </Field>
        {error ? <Alert variant="danger">{error}</Alert> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setStep('view')} disabled={busy}>
            {tc('common.back')}
          </Button>
          <Button type="submit" variant="danger" loading={busy} disabled={busy}>
            {t('removeConfirm')}
          </Button>
        </DialogFooter>
      </form>
    );

  return (
    <form
      noValidate
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        record();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('recordTitle')}</DialogTitle>
        <DialogDescription>{name ? t.rich('recordBody', { name, b: (chunks) => <span dir="auto">{chunks}</span> }) : t('recordBodyNoName')}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4">
        <Field id="consent-given-by" label={t('givenBy')} required error={problemFor('givenBy')}>
          <Input id="consent-given-by" value={form.givenBy} maxLength={160} dir="auto" autoComplete="off" aria-invalid={Boolean(problemFor('givenBy'))} onChange={(e) => set('givenBy', e.target.value)} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="consent-date" label={t('givenAt')} required error={problemFor('date')}>
            <Input id="consent-date" type="date" value={form.date} max={dateInputValue(new Date())} dir="ltr" aria-invalid={Boolean(problemFor('date'))} onChange={(e) => set('date', e.target.value)} />
          </Field>
          <Field id="consent-source" label={t('source')} required error={problemFor('source')}>
            <Select value={form.source} onValueChange={(value) => set('source', value as TypedConsentSource)}>
              <SelectTrigger id="consent-source" aria-invalid={Boolean(problemFor('source'))}>
                <SelectValue placeholder={t('sourcePlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {CONSENT_SOURCES.map((source) => (
                  <SelectItem key={source} value={source}>
                    {t(`how.${source}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
        <Field id="consent-evidence" label={t('evidence')} required description={t('evidenceHint')} error={problemFor('evidence')}>
          <Textarea id="consent-evidence" value={form.evidence} rows={3} dir="auto" aria-invalid={Boolean(problemFor('evidence'))} onChange={(e) => set('evidence', e.target.value)} />
        </Field>
        <p className="text-sm text-muted-foreground">{t('noCall')}</p>
      </div>
      {error ? <Alert variant="danger">{error}</Alert> : null}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={hasCallingConsent(lead) ? () => setStep('view') : onClose} disabled={busy}>
          {hasCallingConsent(lead) ? tc('common.back') : tc('common.cancel')}
        </Button>
        <Button type="submit" loading={busy} disabled={busy}>
          {t('save')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * What a call of ours heard: the agent's question, the caller's own words, the call and its
 * time. Read fresh, because a withdrawal or a colleague may have settled it since the list loaded.
 */
function SuggestionOnRecord({ leadId, busy, error, onConfirm, onReject, onByHand }: { leadId: string; busy: boolean; error: string | null; onConfirm: (id: string) => void; onReject: (id: string) => void; onByHand: () => void }) {
  const t = useTranslations('dashboard.leads.consent');
  const api = useApi();
  const detail = useGetLead(api, { id: leadId }, { staleTime: 0 });
  if (detail.isPending) return <Lines count={4} />;
  if (detail.isError) return <LoadError compact error={detail.error} onRetry={() => void detail.refetch()} />;
  const suggestion = detail.data.consent_suggestion;
  if (!suggestion)
    return (
      <>
        <Alert variant="neutral">{t('suggestionGone')}</Alert>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onByHand}>
            {t('byHand')}
          </Button>
        </DialogFooter>
      </>
    );
  return (
    <>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-[auto_1fr]">
        <dt className="text-muted-foreground">{t('rows.call')}</dt>
        <dd>
          {formatDateTime(suggestion.call_at)}
          {suggestion.caller_number ? (
            <span dir="ltr" className="ms-2 text-muted-foreground">
              {suggestion.caller_number}
            </span>
          ) : null}
          <a href={callPath(suggestion.call_id)} target="_blank" rel="noreferrer" className="block w-fit font-medium text-accent-foreground underline underline-offset-4">
            {t('openCall')}
          </a>
        </dd>
        {suggestion.agent_question ? (
          <>
            <dt className="text-muted-foreground">{t('rows.asked')}</dt>
            <dd dir="auto" className="[overflow-wrap:anywhere]">{suggestion.agent_question}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{t('rows.said')}</dt>
        <dd dir="auto" className="font-medium [overflow-wrap:anywhere]">{suggestion.caller_words}</dd>
      </dl>
      <p className="text-sm text-muted-foreground">{t('reviewNote')}</p>
      {error ? <Alert variant="danger">{error}</Alert> : null}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onByHand} disabled={busy}>
          {t('byHand')}
        </Button>
        <Button type="button" variant="outline" onClick={() => onReject(suggestion.id)} disabled={busy}>
          {t('reject')}
        </Button>
        <Button type="button" onClick={() => onConfirm(suggestion.id)} loading={busy} disabled={busy}>
          {t('confirm')}
        </Button>
      </DialogFooter>
    </>
  );
}

/** The consent a lead holds, read fresh: who agreed, when, how, what to, and who wrote it down. */
function ConsentOnRecord({ leadId }: { leadId: string }) {
  const t = useTranslations('dashboard.leads.consent');
  const api = useApi();
  const detail = useGetLead(api, { id: leadId }, { staleTime: 0 });
  if (detail.isPending) return <Lines count={4} />;
  if (detail.isError) return <LoadError compact error={detail.error} onRetry={() => void detail.refetch()} />;
  const consent = detail.data.consent;
  if (!consent) return <Alert variant="neutral">{t('noneNow')}</Alert>;
  const missing = <span className="text-muted-foreground">{t('notOnRecord')}</span>;
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-[auto_1fr]">
      <dt className="text-muted-foreground">{t('rows.givenBy')}</dt>
      <dd dir="auto" className="[overflow-wrap:anywhere]">{consent.given_by ?? missing}</dd>
      <dt className="text-muted-foreground">{t('rows.givenAt')}</dt>
      <dd>{consent.given_at ? formatDate(consent.given_at) : missing}</dd>
      <dt className="text-muted-foreground">{t('rows.source')}</dt>
      <dd>{t(`how.${consent.source}`)}</dd>
      <dt className="text-muted-foreground">{t('rows.evidence')}</dt>
      <dd dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{consent.evidence ?? missing}</dd>
      <dt className="text-muted-foreground">{t('rows.recordedBy')}</dt>
      <dd>
        {consent.recorded_by_user_id ? (
          <span dir="auto">{consent.recorded_by_name ?? t('formerMember')}</span>
        ) : (
          missing
        )}
        <span className="block text-xs text-muted-foreground">{formatDateTime(consent.recorded_at)}</span>
      </dd>
    </dl>
  );
}

'use client';

import { createFunnel, useApi, useListFunnelTemplates } from '@portal/api-client';
import type { FunnelResponse } from '@portal/schemas';
import { Alert, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, Input, RadioCard, RadioGroup, toast } from '@portal/ui';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { Lines, LoadError } from '@/src/components/dashboard/query-states';
import { errorMessage } from '@/src/lib/errors';
import { useServerCopy } from '@/src/i18n/server-copy';
import { useFunnelCache } from './funnel-bits';

/** C6 "New funnel from template" (CRM §5.3): pick one of the staff-managed templates, name it. */
export function NewFunnelDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: (funnel: FunnelResponse) => void }) {
  const t = useTranslations('dashboard.funnels.newDialog');
  const tc = useTranslations();
  const api = useApi();
  const copy = useServerCopy();
  const templates = useListFunnelTemplates(api, { enabled: open, staleTime: 5 * 60_000 });
  const cache = useFunnelCache();
  const [templateId, setTemplateId] = React.useState('');
  const [name, setName] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setTemplateId('');
    setName('');
    setError(null);
  }, [open]);

  async function create() {
    if (!templateId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const funnel = await createFunnel(api, { template_id: templateId, ...(name.trim() ? { name: name.trim() } : {}) });
      cache(funnel);
      toast.success(t('created'));
      onOpenChange(false);
      onCreated(funnel);
    } catch (e) {
      setError(errorMessage(e, tc));
    } finally {
      setBusy(false);
    }
  }

  const list = templates.data?.templates ?? [];
  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent closeLabel={tc('common.close')} className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          {templates.isPending ? (
            <Lines count={4} />
          ) : templates.isError ? (
            <LoadError compact error={templates.error} onRetry={() => void templates.refetch()} />
          ) : list.length === 0 ? (
            <Alert variant="neutral">{t('noTemplates')}</Alert>
          ) : (
            <RadioGroup value={templateId} onValueChange={setTemplateId} aria-label={t('template')} className="grid gap-2">
              {list.map((template) => (
                <RadioCard
                  key={template.id}
                  value={template.id}
                  title={copy.funnelTemplateName(template.id, template.name)}
                  description={
                    <>
                      {copy.funnelTemplateDescription(template.id, template.description)}
                      <span className="mt-1 block text-xs">{t('stages', { n: template.stages.length })}</span>
                    </>
                  }
                />
              ))}
            </RadioGroup>
          )}
          <Field id="funnel-name" label={t('name')} description={t('nameHint')} optional optionalLabel={tc('common.optional')}>
            <Input id="funnel-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} dir="auto" />
          </Field>
          {error ? <Alert variant="danger">{error}</Alert> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
              {tc('common.cancel')}
            </Button>
            <Button type="submit" loading={busy} disabled={busy || !templateId}>
              {t('create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

'use client';

import { useApi, useGetFunnelPlaybook } from '@portal/api-client';
import { Alert, Sheet, SheetContent, SheetDescription, SheetTitle } from '@portal/ui';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { Lines, LoadError } from '@/src/components/dashboard/query-states';

/**
 * C6 "Preview agent playbook": the stage playbook an outbound agent of this funnel is given,
 * read-only. It is written from the saved stages, so unsaved edits are named, not shown.
 */
export function PlaybookSheet({ funnelId, open, unsaved, onOpenChange }: { funnelId: string; open: boolean; unsaved: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('dashboard.funnels.playbook');
  const tc = useTranslations();
  const api = useApi();
  const playbook = useGetFunnelPlaybook(api, { id: funnelId }, { enabled: open, staleTime: 0 });
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={tc('common.close')} className="flex w-full flex-col gap-4 overflow-y-auto p-5 sm:max-w-xl">
        <div className="flex flex-col gap-1 pe-8">
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('description')}</SheetDescription>
        </div>
        {unsaved ? <Alert variant="warning">{t('unsaved')}</Alert> : null}
        {playbook.isPending ? (
          <Lines count={8} />
        ) : playbook.isError ? (
          <LoadError compact error={playbook.error} onRetry={() => void playbook.refetch()} />
        ) : (
          <>
            <pre dir="ltr" className="whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-4 text-start font-mono text-xs leading-relaxed">
              {playbook.data.text}
            </pre>
            <p className="text-xs text-muted-foreground">{t('note')}</p>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

'use client';

import { useApi, useListLeads } from '@portal/api-client';
import type { LeadSummary } from '@portal/schemas';
import { Badge, Button, EmptyState, Skeleton } from '@portal/ui';
import { Users } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { DataTable, type DataColumn } from '@/src/components/dashboard/data-table';
import { useFunnels } from '@/src/components/dashboard/funnels/funnel-bits';
import { LeadConsentDialog } from '@/src/components/dashboard/leads/lead-consent-dialog';
import { Pager } from '@/src/components/dashboard/pager';
import { LoadError } from '@/src/components/dashboard/query-states';
import { PageHeader } from '@/src/components/shell/portal-shell';
import { consentAction, leadName, leadPlace, leadSource } from '@/src/dashboard/leads-view';
import { formatDate, formatPhone } from '@/src/lib/format';
import { useCursorPager } from '@/src/lib/use-cursor-pager';
import { integrationAppPath, routes } from '@/src/routes';
import { useRole } from '@/src/workspace/use-role';

const PAGE = 25;

/**
 * Every lead of the workspace in one list, newest first, whichever way it arrived: made in
 * Oraly or brought in from HubSpot. The Source column says which. This is the list the C1
 * board (CRM §10) will replace; until the C2 card exists a row opens nothing.
 */
export function LeadsList({ canImport }: { canImport: boolean }) {
  const t = useTranslations('dashboard.leads');
  const api = useApi();
  const pager = useCursorPager();
  const leads = useListLeads(api, { limit: PAGE, ...(pager.cursor ? { cursor: pager.cursor } : {}) }, { staleTime: 15_000 });
  const funnels = useFunnels().data?.funnels;
  const { canEdit } = useRole();
  // The open dialog's lead, by id, so the dialog follows the list when it is read again.
  const [consentFor, setConsentFor] = React.useState<string | null>(null);

  const columns: Array<DataColumn<LeadSummary>> = [
    {
      key: 'name',
      header: t('columns.name'),
      card: 'title',
      cell: (lead) => {
        const name = leadName(lead.contact);
        return name ? (
          <span dir="auto" className="font-medium [overflow-wrap:anywhere]">
            {name}
          </span>
        ) : (
          <span className="text-muted-foreground">{t('noName')}</span>
        );
      },
    },
    {
      key: 'phone',
      header: t('columns.phone'),
      card: 'subtitle',
      cell: (lead) => (
        <span dir="ltr" className="whitespace-nowrap">
          {lead.contact.phone_masked ? lead.contact.phone : formatPhone(lead.contact.phone)}
        </span>
      ),
    },
    {
      key: 'source',
      header: t('columns.source'),
      card: 'badge',
      cell: (lead) => {
        const source = leadSource(lead.source);
        if (source.kind === 'hubspot' || source.kind === 'zoho') return <Badge variant="primary">{t(`source.${source.kind}`)}</Badge>;
        if (source.kind === 'oraly') return <Badge variant="outline">{t('source.oraly')}</Badge>;
        return (
          <Badge variant="outline">
            <span dir="auto">{source.text}</span>
          </Badge>
        );
      },
    },
    {
      key: 'place',
      header: t('columns.place'),
      cell: (lead) => {
        const place = leadPlace(lead, funnels);
        if (!place.workflow) return <span className="text-muted-foreground">–</span>;
        return (
          <span className="flex flex-col">
            <span dir="auto">{place.stage ?? '–'}</span>
            <span dir="auto" className="text-xs text-muted-foreground">
              {place.workflow}
            </span>
          </span>
        );
      },
    },
    {
      key: 'consent',
      header: t('columns.consent'),
      cell: (lead) =>
        lead.consent_source === 'none' ? (
          <span className="flex flex-col">
            <span className="text-muted-foreground">{t('consent.none')}</span>
            {lead.consent_suggested ? <span className="text-xs text-warning-emphasis">{t('consent.suggested')}</span> : null}
          </span>
        ) : (
          <span className="flex flex-col">
            <span>{t(`consent.how.${lead.consent_source}`)}</span>
            {lead.consent_at ? <span className="text-xs text-muted-foreground">{formatDate(lead.consent_at)}</span> : null}
          </span>
        ),
    },
    { key: 'added', header: t('columns.added'), cell: (lead) => <span className="whitespace-nowrap">{formatDate(lead.created_at)}</span> },
    ...(canEdit
      ? [
          {
            key: 'actions',
            header: <span className="sr-only">{t('columns.actions')}</span>,
            card: 'actions',
            cell: (lead) => (
              <Button variant={consentAction(lead) === 'review' ? 'primary' : 'outline'} size="sm" className="max-sm:min-h-11!" onClick={() => setConsentFor(lead.id)}>
                {t(`consent.${consentAction(lead)}`)}
              </Button>
            ),
          } satisfies DataColumn<LeadSummary>,
        ]
      : []),
  ];

  const page = leads.data;
  const consentLead = page?.items.find((lead) => lead.id === consentFor) ?? null;
  return (
    <>
      <PageHeader
        title={t('title')}
        description={t('subtitle')}
        actions={
          <Button asChild variant="outline">
            <Link href={routes.app.leadFunnels}>{t('workflows')}</Link>
          </Button>
        }
      />
      {leads.isPending ? (
        <div className="flex flex-col gap-2" aria-busy>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : leads.isError ? (
        <LoadError title={t('loadFailed')} error={leads.error} onRetry={() => void leads.refetch()} />
      ) : page && page.items.length === 0 && !pager.hasPrevious ? (
        <EmptyState
          icon={<Users />}
          title={t('empty')}
          description={t(canImport ? 'emptyBodyImport' : 'emptyBody')}
          action={
            canImport ? (
              <Button asChild variant="outline">
                <Link href={integrationAppPath('hubspot')}>{t('emptyImport')}</Link>
              </Button>
            ) : undefined
          }
        />
      ) : page ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">{t('total', { count: page.total })}</p>
          <DataTable rows={page.items} columns={columns} rowKey={(lead) => lead.id} label={t('title')} />
          <p className="text-xs text-muted-foreground">{t('consentNote')}</p>
          <Pager page={pager.page} hasPrevious={pager.hasPrevious} hasNext={Boolean(page.next_cursor)} onPrevious={pager.previous} onNext={() => pager.next(page.next_cursor)} />
        </div>
      ) : null}
      <LeadConsentDialog lead={consentLead} onClose={() => setConsentFor(null)} />
    </>
  );
}

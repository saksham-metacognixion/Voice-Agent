'use client';

import { useApi, useListAppointments } from '@portal/api-client';
import type { AppointmentItem } from '@portal/schemas';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, EmptyState, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Skeleton } from '@portal/ui';
import { CalendarCheck } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { DataTable, type DataColumn } from '@/src/components/dashboard/data-table';
import { Pager } from '@/src/components/dashboard/pager';
import { LoadError } from '@/src/components/dashboard/query-states';
import { callBookingReason } from '@/src/dashboard/booking-view';
import { formatDateTime, formatPhone } from '@/src/lib/format';
import { useCursorPager } from '@/src/lib/use-cursor-pager';
import { callPath } from '@/src/routes';
import { useWorkspace } from '@/src/workspace/workspace-provider';

type View = 'upcoming' | 'all';

/**
 * `GET /booking/appointments`: what the agents booked, read from our own rows and never
 * from what an agent said (ADR 0050). "Upcoming" is what a business looks for first;
 * "All attempts" adds the ones that were not booked, with the reason.
 */
export function AppointmentsCard() {
  const t = useTranslations('dashboard.settings.appointments');
  const tb = useTranslations('dashboard.calls.detail.booking');
  const api = useApi();
  const timeZone = useWorkspace().workspace?.timezone;
  const [view, setView] = React.useState<View>('upcoming');
  const pager = useCursorPager();
  const list = useListAppointments(api, { limit: 25, view, ...(pager.cursor ? { cursor: pager.cursor } : {}) }, { staleTime: 15_000 });

  const columns: Array<DataColumn<AppointmentItem>> = [
    { key: 'when', header: t('columns.when'), card: 'title', cell: (a) => <span className="whitespace-nowrap tabular-nums">{formatDateTime(a.starts_at, timeZone)}</span> },
    {
      key: 'caller',
      header: t('columns.caller'),
      card: 'subtitle',
      cell: (a) => (
        <span className="flex min-w-0 flex-col">
          <span className="break-words" dir="auto">{a.caller_name || tb('noName')}</span>
          {a.caller_phone ? <span className="text-xs text-muted-foreground" dir="ltr">{formatPhone(a.caller_phone)}</span> : null}
          {a.caller_email ? <span className="break-all text-xs text-muted-foreground" dir="ltr">{a.caller_email}</span> : null}
        </span>
      ),
    },
    {
      key: 'status',
      header: t('columns.status'),
      card: 'badge',
      cell: (a) => (
        <span className="flex flex-col items-start gap-1">
          <Badge variant={a.status === 'confirmed' ? 'default' : 'outline'}>{tb(`statuses.${a.status}`)}</Badge>
          {a.status === 'failed' ? <span className="text-xs text-muted-foreground">{tb(`reasons.${callBookingReason(a.failure_reason)}`)}</span> : null}
        </span>
      ),
    },
    {
      key: 'call',
      header: t('columns.call'),
      card: 'actions',
      cell: (a) =>
        a.call_id ? (
          <Link href={callPath(a.call_id)} className="text-primary hover:underline">
            {t('openCall')}
          </Link>
        ) : (
          <span className="text-muted-foreground">{t('noCall')}</span>
        ),
    },
  ];

  const page = list.data;
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle className="flex items-center gap-2">
            <CalendarCheck className="size-4 text-primary" aria-hidden /> {t('title')}
          </CardTitle>
          <CardDescription>{t('body')}</CardDescription>
        </div>
        <div className="w-full sm:w-48">
          <Select
            value={view}
            onValueChange={(v) => {
              setView(v as View);
              pager.reset();
            }}
          >
            <SelectTrigger aria-label={t('view')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="upcoming">{t('views.upcoming')}</SelectItem>
              <SelectItem value="all">{t('views.all')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {list.isPending ? (
          <Skeleton className="h-40 w-full" aria-busy />
        ) : list.isError ? (
          <LoadError compact error={list.error} onRetry={() => void list.refetch()} />
        ) : !page || page.items.length === 0 ? (
          <EmptyState className="py-8" icon={<CalendarCheck />} title={view === 'upcoming' ? t('emptyUpcoming') : t('emptyAll')} />
        ) : (
          <>
            <DataTable label={t('label')} rows={page.items} columns={columns} rowKey={(a) => a.id} />
            <Pager page={pager.page} hasPrevious={pager.hasPrevious} hasNext={Boolean(page.next_cursor)} onPrevious={pager.previous} onNext={() => pager.next(page.next_cursor)} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

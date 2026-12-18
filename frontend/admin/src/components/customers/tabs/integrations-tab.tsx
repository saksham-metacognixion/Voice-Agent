'use client';

import { useAdminCustomerIntegrationDeliveries, useAdminCustomerIntegrations, useApi } from '@portal/api-client';
import type { AdminIntegrationDelivery } from '@portal/schemas';
import { Badge, Card, CardContent, CardHeader, CardTitle } from '@portal/ui';
import * as React from 'react';
import { Copyable } from '@/src/components/common/copyable';
import { DataTable, type DataColumn } from '@/src/components/common/data-table';
import { FilterBar, FilterSelect } from '@/src/components/common/filter-bar';
import { Pager } from '@/src/components/common/pager';
import { Fact, FactGrid, Lines, LoadError, QueryList } from '@/src/components/common/query-states';
import { formatDateTime, humanize, relativeTime } from '@/src/lib/format';
import { DELIVERY_STATUSES, deliveryReasonText, deliveryStatusLabel, deliveryStatusVariant, failedTryText } from '@/src/lib/integration-deliveries';
import { useCursorPager } from '@/src/lib/use-cursor-pager';

const LIMIT = 25;
type Status = AdminIntegrationDelivery['status'];

/**
 * SA2 Integrations (ADR 0055): what the workspace connected and switched on, then every send
 * to the other product with what a failed try met. Read-only: nothing is retried from here.
 */
/** How each connected app is named to staff. */
const APP_NAMES: Record<string, string> = { hubspot: 'HubSpot', zoho: 'Zoho CRM' };

export function IntegrationsTab({ customerId }: { customerId: string }) {
  return (
    <div className="flex flex-col gap-4">
      <Connections customerId={customerId} />
      <Deliveries customerId={customerId} />
    </div>
  );
}

function Connections({ customerId }: { customerId: string }) {
  const api = useApi();
  const overview = useAdminCustomerIntegrations(api, { id: customerId });
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Connected apps</CardTitle>
        </CardHeader>
        <CardContent>
          {overview.isPending ? (
            <Lines />
          ) : overview.isError ? (
            <LoadError compact error={overview.error} onRetry={() => void overview.refetch()} />
          ) : overview.data.connections.length === 0 ? (
            <p className="text-sm text-muted-foreground">No app is connected.</p>
          ) : (
            <div className="flex flex-col gap-4">
              {overview.data.connections.map((c) => (
                <FactGrid key={c.provider} columns={2}>
                  <Fact label="App">{APP_NAMES[c.provider] ?? humanize(c.provider)}</Fact>
                  <Fact label="Connection">
                    <Badge variant={c.status === 'active' ? 'success' : 'warning'}>{c.status === 'active' ? 'Active' : 'Needs reconnecting'}</Badge>
                  </Fact>
                  <Fact label="Account" wrap>
                    {c.account_name ?? '–'}
                  </Fact>
                  <Fact label="Account id">
                    <Copyable value={c.account_id} full />
                  </Fact>
                  <Fact label="Connected">{formatDateTime(c.connected_at)}</Fact>
                </FactGrid>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Automations</CardTitle>
        </CardHeader>
        <CardContent>
          {overview.isPending ? (
            <Lines />
          ) : overview.isError ? (
            <p className="text-sm text-muted-foreground">Not loaded.</p>
          ) : overview.data.automations.length === 0 ? (
            <p className="text-sm text-muted-foreground">None has been switched on.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {overview.data.automations.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{a.name}</p>
                    <p className="text-xs text-muted-foreground">Changed {formatDateTime(a.changed_at)}</p>
                  </div>
                  <Badge variant={a.enabled ? 'success' : 'outline'}>{a.enabled ? 'On' : 'Off'}</Badge>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Deliveries({ customerId }: { customerId: string }) {
  const api = useApi();
  const pager = useCursorPager();
  const [status, setStatus] = React.useState<Status | undefined>();
  const list = useAdminCustomerIntegrationDeliveries(api, { id: customerId }, { status, cursor: pager.cursor, limit: LIMIT });

  const columns: Array<DataColumn<AdminIntegrationDelivery>> = [
    { key: 'time', header: 'Event', cell: (r) => <span className="whitespace-nowrap">{formatDateTime(r.created_at, { seconds: true })}</span> },
    {
      key: 'automation',
      header: 'Automation',
      cell: (r) => (
        <div className="flex min-w-40 flex-col gap-0.5">
          <span>{r.automation_name ?? r.automation_id}</span>
          <code className="text-xs text-muted-foreground">{r.event}</code>
        </div>
      ),
    },
    { key: 'lead', header: 'Lead', cell: (r) => <Copyable value={r.lead_id} /> },
    {
      key: 'status',
      header: 'Status',
      cell: (r) => (
        <div className="flex min-w-44 flex-col items-start gap-0.5">
          <Badge variant={deliveryStatusVariant(r.status)}>{deliveryStatusLabel(r.status)}</Badge>
          {deliveryReasonText(r) ? <span className="text-xs text-muted-foreground">{deliveryReasonText(r)}</span> : null}
          {r.next_attempt_at ? <span className="text-xs text-muted-foreground">Next try {relativeTime(r.next_attempt_at)}</span> : null}
        </div>
      ),
    },
    { key: 'tries', header: 'Tries', align: 'right', cell: (r) => r.attempts },
    {
      key: 'failed_try',
      header: 'Last failed try',
      cell: (r) => {
        const text = failedTryText(r);
        if (!text) return <span className="text-muted-foreground">–</span>;
        return (
          <div className="flex min-w-52 flex-col gap-0.5">
            <span className="break-words font-mono text-xs">{text}</span>
            <span className="text-xs text-muted-foreground">{formatDateTime(r.last_attempt_at, { seconds: true })}</span>
          </div>
        );
      },
    },
    { key: 'contact', header: 'Contact id', cell: (r) => (r.external_id ? <Copyable value={r.external_id} full /> : <span className="text-muted-foreground">–</span>) },
  ];

  return (
    <section className="flex flex-col gap-3" aria-labelledby="integration-sends">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="integration-sends" className="text-sm font-semibold">
          Sends
        </h2>
        <FilterBar>
          <FilterSelect
            label="Status"
            allLabel="All statuses"
            value={status}
            onChange={(v) => {
              pager.reset();
              setStatus(v as Status | undefined);
            }}
            options={DELIVERY_STATUSES}
          />
        </FilterBar>
      </div>
      <QueryList
        query={list}
        rows={list.data?.items}
        empty={status ? { title: 'No sends with this status' } : { title: 'Nothing has been sent', description: 'A send appears here when a lead is created or changes stage while an automation is on and its app is connected.' }}
      >
        {(rows) => <DataTable rows={rows} columns={columns} rowKey={(r) => r.id} label="Sends to connected apps" />}
      </QueryList>
      <Pager page={pager.page} pageSize={LIMIT} count={list.data?.items.length} total={list.data?.total} hasPrevious={pager.hasPrevious} hasNext={Boolean(list.data?.next_cursor)} onPrevious={pager.previous} onNext={() => pager.next(list.data?.next_cursor)} />
    </section>
  );
}

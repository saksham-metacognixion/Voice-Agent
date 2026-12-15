'use client';

import { disconnectHubSpot, isApiError, setAutomation, startHubSpotConnect, useApi, useGetIntegrations, useListAutomations } from '@portal/api-client';
import type { AutomationItem, AutomationsResponse, IntegrationConnection, IntegrationItem, IntegrationsOverview } from '@portal/schemas';
import {
  Alert,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Skeleton,
  Switch,
  toast,
} from '@portal/ui';
import { ChevronLeft, Workflow } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { track } from '@/src/analytics/posthog';
import { ConfirmDialog } from '@/src/components/dashboard/confirm-dialog';
import { LoadError } from '@/src/components/dashboard/query-states';
import {
  type AppGroup,
  appGroups,
  connectionOf,
  connectionPanel,
  integrationReturn,
  showNotYetNotice,
  showPlanNotice,
  switchBlock,
  rowNotice,
} from '@/src/dashboard/automations-view';
import { useServerCopy } from '@/src/i18n/server-copy';
import { errorMessage } from '@/src/lib/errors';
import { formatDate } from '@/src/lib/format';
import { useUrlQuery } from '@/src/lib/use-url-query';
import { integrationAppPath, routes, settingsPath } from '@/src/routes';

/**
 * D6 Integrations: the catalogue of automations Oraly runs for the customer, as one card per
 * app. A card opens that app's automations (`?app=`, so the back button closes it), with the
 * app's connection above them where it can be connected here (HubSpot, ADR 0055). A switch
 * saves the choice. Each row says what its automation is doing: waiting for its app, sending, or failing.
 */
export function AutomationsCard() {
  const t = useTranslations('dashboard.settings.automations');
  const api = useApi();
  const automations = useListAutomations(api, { staleTime: 30_000 });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Workflow className="size-4 text-primary" aria-hidden /> {t('title')}
        </CardTitle>
        <CardDescription>{t('body')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {automations.isPending ? (
          <Skeleton className="h-40 w-full" aria-busy />
        ) : automations.isError ? (
          <LoadError compact error={automations.error} onRetry={() => void automations.refetch()} />
        ) : (
          <AutomationList list={automations.data} />
        )}
      </CardContent>
    </Card>
  );
}

function AutomationList({ list }: { list: AutomationsResponse }) {
  const t = useTranslations('dashboard.settings.automations');
  const [params] = useUrlQuery();
  const api = useApi();
  // A failure here hides the connection panels only; the switches still work.
  const connections = useGetIntegrations(api, { staleTime: 30_000 }).data?.items;
  const groups = appGroups(list.items);
  const open = groups.find((g) => g.key === params.get('app')) ?? null;
  const openConnection = open ? connectionOf(connections, open.name) : undefined;
  useConnectReturn();

  if (list.items.length === 0)
    return (
      <EmptyState
        className="py-8"
        icon={<Workflow />}
        title={t('empty')}
        description={t('emptyBody')}
      />
    );

  return (
    <>
      {showPlanNotice(list) ? (
        <Alert
          variant="warning"
          title={t('notInPlanTitle')}
          actions={
            <Button asChild variant="outline" size="sm">
              <Link href={routes.app.wallet}>{t('seePacks')}</Link>
            </Button>
          }
        >
          {t('notInPlanBody')}
        </Alert>
      ) : showNotYetNotice(list) ? (
        <Alert variant="warning" title={t('notYetTitle')}>
          {t('notYetBody')}
        </Alert>
      ) : null}
      {open ? (
        <section aria-labelledby="automation-app-heading" className="flex flex-col gap-3">
          <Link
            href={settingsPath('integrations')}
            className="inline-flex min-h-11 items-center gap-1 self-start text-sm text-muted-foreground hover:text-foreground"
          >
            <ChevronLeft className="size-4" aria-hidden /> {t('apps.all')}
          </Link>
          <h3 id="automation-app-heading" className="text-base font-semibold">
            {open.name}
          </h3>
          {open.key === 'hubspot' ? <HubSpotPanel list={list} item={openConnection} /> : null}
          <ul className="divide-y divide-border rounded-lg border border-border">
            {open.items.map((item) => (
              <AutomationRow key={item.id} list={list} item={item} connectable={openConnection !== undefined} />
            ))}
          </ul>
        </section>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {groups.map((group) => (
            <AppCard key={group.key} group={group} connection={connectionOf(connections, group.name)?.connection ?? null} />
          ))}
        </ul>
      )}
    </>
  );
}

/** One app: its name, what it can do (its automations by name) and how many are on. */
function AppCard({ group, connection }: { group: AppGroup<AutomationItem>; connection: IntegrationConnection | null }) {
  const t = useTranslations('dashboard.settings.automations');
  const copy = useServerCopy();
  return (
    <li>
      <Link
        href={integrationAppPath(group.key)}
        className="flex h-full flex-col gap-3 rounded-lg border border-border bg-card p-4 transition-colors hover:border-primary hover:bg-muted/40 active:bg-muted"
      >
        <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="text-base font-semibold">{group.name}</span>
          {connection ? (
            <span className={connection.status === 'active' ? 'text-sm text-success-emphasis' : 'text-sm text-warning-emphasis'}>
              {t(connection.status === 'active' ? 'apps.connected' : 'apps.reconnect')}
            </span>
          ) : null}
        </span>
        <span className="flex flex-col gap-1 text-sm text-muted-foreground">
          {group.items.map((item) => (
            <span key={item.id}>{copy.automationName(item.id, item.name)}</span>
          ))}
        </span>
        <span
          className={
            group.on > 0
              ? 'mt-auto text-sm font-medium text-success-emphasis'
              : 'mt-auto text-sm text-muted-foreground'
          }
        >
          {group.on > 0 ? t('apps.on', { on: group.on, total: group.items.length }) : t('apps.off')}
        </span>
      </Link>
    </li>
  );
}

function AutomationRow({ list, item, connectable }: { list: AutomationsResponse; item: AutomationItem; connectable: boolean }) {
  const t = useTranslations('dashboard.settings.automations');
  const tc = useTranslations();
  const copy = useServerCopy();
  const api = useApi();
  const queryClient = useQueryClient();
  const [busy, setBusy] = React.useState(false);
  const name = copy.automationName(item.id, item.name);
  const descriptionId = `automation-${item.id}-description`;

  async function change(enabled: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await setAutomation(api, { id: item.id }, { enabled });
      await queryClient.invalidateQueries({ queryKey: ['listAutomations'] });
      track('automation_switched', { automation_id: item.id, enabled });
      toast.success(t(enabled ? 'turnedOn' : 'turnedOff', { name }));
    } catch (err) {
      toast.error(errorMessage(err, tc));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex items-start justify-between gap-4 p-4">
      <div className="min-w-0">
        <p className="text-sm font-medium">{name}</p>
        <p id={descriptionId} className="mt-0.5 text-sm text-muted-foreground">
          {copy.automationDescription(item.id, item.description)}
        </p>
        <RowStatus item={item} connectable={connectable} />
      </div>
      <Switch
        checked={item.enabled}
        disabled={busy || switchBlock(list, item) !== null}
        onCheckedChange={(checked) => void change(checked)}
        aria-label={t('switchLabel', { name })}
        aria-describedby={descriptionId}
      />
    </li>
  );
}

/** Under an automation: why it is not sending, or what it sent lately. */
function RowStatus({ item, connectable }: { item: AutomationItem; connectable: boolean }) {
  const t = useTranslations('dashboard.settings.automations');
  const notice = rowNotice(item, connectable);
  if (notice === null) return null;
  const app = item.app_name;
  const warning = { connect_app: 'waiting', no_sends_yet: 'waitingSends', reconnect: 'statusReconnect', failing: 'statusFailing' } as const;
  const { sent, pending, ambiguous, failed } = item.recent;
  const sending = notice === 'running' || notice === 'failing';
  return (
    <div className="mt-1 flex flex-col gap-0.5 text-xs">
      {notice !== 'running' ? (
        <p className="text-warning-emphasis">{notice === 'failing' && item.last_failure ? t(`statusFailingBecause.${item.last_failure}`, { app }) : t(warning[notice], { app })}</p>
      ) : null}
      {sending ? (
        <p className="text-muted-foreground">
          {t('recentSent', { count: sent })}
          {pending > 0 ? ` · ${t('recentPending', { count: pending })}` : null}
          {failed > 0 ? ` · ${t('recentFailed', { count: failed })}` : null}
        </p>
      ) : null}
      {sending && ambiguous > 0 ? <p className="text-warning-emphasis">{t('recentAmbiguous', { count: ambiguous, app })}</p> : null}
    </div>
  );
}

const INTEGRATIONS_KEY = ['getIntegrations'];

/** One message for HubSpot's redirect back, then the parameter goes so a reload does not repeat it. */
function useConnectReturn() {
  const t = useTranslations('dashboard.settings.automations.hubspot.returned');
  const queryClient = useQueryClient();
  const [params, setParams] = useUrlQuery();
  const handled = React.useRef(false);
  const outcome = integrationReturn(params.get('hubspot'));

  React.useEffect(() => {
    if (handled.current || !params.has('hubspot')) return;
    handled.current = true;
    if (outcome) {
      track('integration_connect_returned', { provider: 'hubspot', outcome });
      if (outcome === 'connected') toast.success(t('connected'));
      else toast.error(t(outcome));
      void queryClient.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
    }
    setParams((next) => next.delete('hubspot'), 'replace');
  }, [outcome, params, queryClient, setParams, t]);
}

/** Starts HubSpot's consent flow: the API answers where to send the browser. */
function useHubSpotConnect() {
  const tc = useTranslations();
  const api = useApi();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Back from HubSpot's consent screen restores this page from the back/forward cache with
  // `busy` still true, and the button would spin for ever.
  React.useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setBusy(false);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  async function connect(reconnect: boolean) {
    setBusy(true);
    setError(null);
    try {
      const { url } = await startHubSpotConnect(api);
      track('integration_connect_started', { provider: 'hubspot', reconnect });
      window.location.assign(url);
      // Stay busy: the page is being replaced.
    } catch (e) {
      setError(errorMessage(e, tc));
      setBusy(false);
    }
  }
  return { connect, busy, error };
}

/** The HubSpot account of the workspace, above HubSpot's automations: connect, see, reconnect, disconnect. */
function HubSpotPanel({ list, item }: { list: AutomationsResponse; item: IntegrationItem | undefined }) {
  const t = useTranslations('dashboard.settings.automations.hubspot');
  const { connect, busy, error } = useHubSpotConnect();
  const panel = connectionPanel(item, list);
  const connection = item?.connection ?? null;
  if (panel === 'none' || panel === 'not_in_plan') return null;

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
      {panel === 'connect' ? (
        <>
          <p className="text-sm font-medium">{t('notConnected')}</p>
          <p className="text-sm text-muted-foreground">{t('asks')}</p>
          <p className="text-sm text-muted-foreground">{t('whoCan')}</p>
          <Button className="self-start" onClick={() => void connect(false)} loading={busy} disabled={busy}>
            {t('connect')}
          </Button>
        </>
      ) : null}
      {connection ? <ConnectedAccount connection={connection} /> : null}
      {panel === 'needs_reconnect' ? (
        <Alert
          variant="warning"
          title={t('reconnectTitle')}
          actions={
            <Button size="sm" onClick={() => void connect(true)} loading={busy} disabled={busy}>
              {t('reconnect')}
            </Button>
          }
        >
          {t('reconnectBody')}
        </Alert>
      ) : null}
      {panel === 'connected' ? <p className="text-sm text-muted-foreground">{t('sendsInfo')}</p> : null}
      {error ? <Alert variant="danger">{error}</Alert> : null}
      {connection ? <DisconnectHubSpot connection={connection} /> : null}
    </div>
  );
}

const accountLabel = (connection: IntegrationConnection) => connection.account_name ?? connection.account_id;

function ConnectedAccount({ connection }: { connection: IntegrationConnection }) {
  const t = useTranslations('dashboard.settings.automations.hubspot');
  const date = formatDate(connection.connected_at);
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-sm font-medium">
        {t.rich('connectedTo', {
          account: accountLabel(connection),
          b: (chunks) => (
            <span dir="ltr" className="[overflow-wrap:anywhere]">
              {chunks}
            </span>
          ),
        })}
      </p>
      <p className="text-sm text-muted-foreground">
        {connection.connected_by ? t('connectedBy', { name: connection.connected_by, date }) : t('connectedOn', { date })}
      </p>
    </div>
  );
}

function DisconnectHubSpot({ connection }: { connection: IntegrationConnection }) {
  const t = useTranslations('dashboard.settings.automations.hubspot');
  const api = useApi();
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);

  async function disconnect() {
    try {
      await disconnectHubSpot(api);
      track('integration_disconnected', { provider: 'hubspot' });
      queryClient.setQueryData<IntegrationsOverview>(INTEGRATIONS_KEY, (prev) =>
        prev ? { items: prev.items.map((i) => (i.provider === 'hubspot' ? { ...i, connection: null } : i)) } : prev,
      );
      toast.success(t('disconnected'));
    } catch (e) {
      // Already gone (another tab, another admin): show the page as it is now. The dialog shows the error.
      if (isApiError(e, 'INTEGRATION_NOT_CONNECTED')) await queryClient.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      throw e;
    }
  }

  return (
    <div className="border-t border-border pt-3">
      <Button variant="outline" onClick={() => setOpen(true)}>
        {t('disconnect')}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t('disconnectTitle')}
        description={t.rich('disconnectBody', {
          account: accountLabel(connection),
          b: (chunks) => (
            <span dir="ltr" className="[overflow-wrap:anywhere]">
              {chunks}
            </span>
          ),
        })}
        consequences={[t('disconnectKeep'), t('disconnectApp')]}
        confirmLabel={t('disconnectConfirm')}
        destructive
        onConfirm={disconnect}
      />
    </div>
  );
}

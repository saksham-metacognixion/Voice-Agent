'use client';

import {
  disconnectGoogleCalendar, isApiError, selectGoogleCalendar, startGoogleCalendarConnect, useApi, useGetCalendar, useListGoogleCalendars,
} from '@portal/api-client';
import type { CalendarConnection, CalendarOverview } from '@portal/schemas';
import { Alert, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, EmptyState, RadioCard, RadioGroup, Skeleton, toast } from '@portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import { CalendarDays, ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { track } from '@/src/analytics/posthog';
import { ConfirmDialog } from '@/src/components/dashboard/confirm-dialog';
import { LoadError } from '@/src/components/dashboard/query-states';
import { AppointmentsCard } from '@/src/components/dashboard/settings/appointments-card';
import { BookingSettingsCard } from '@/src/components/dashboard/settings/booking-settings';
import {
  GOOGLE_ACCOUNT_CONNECTIONS_URL, calendarReturn, calendarTabState, initialCalendarChoice, sortCalendars,
} from '@/src/dashboard/calendar-view';
import { errorMessage } from '@/src/lib/errors';
import { formatDate } from '@/src/lib/format';
import { currentPathWithQuery } from '@/src/lib/query-string';
import { useUrlQuery } from '@/src/lib/use-url-query';
import { routes, withNext } from '@/src/routes';
import { useRole } from '@/src/workspace/use-role';
import { useWorkspace } from '@/src/workspace/workspace-provider';

const OVERVIEW_KEY = ['getCalendar'];
const LIST_KEY = ['listGoogleCalendars'];

/**
 * Settings → Calendar (ADR 0051): the Google account the agent will book into and the one
 * calendar appointments go into. Every member reads it; connecting, choosing and
 * disconnecting are owner/admin, as the API enforces. The second card is the booking
 * settings (ADR 0052, `booking-settings.tsx`).
 *
 * Connecting leaves the portal for Google's consent screen. The API sends the browser back
 * here with `?google=<outcome>`, read once by `useConnectReturn` and then removed.
 */
export function CalendarTab() {
  const t = useTranslations('dashboard.settings.calendar');
  const api = useApi();
  const overview = useGetCalendar(api, { staleTime: 30_000 });
  useConnectReturn();

  if (overview.isPending) return <Skeleton className="h-64 w-full" aria-busy />;
  if (overview.isError) return <LoadError error={overview.error} onRetry={() => void overview.refetch()} />;
  const data = overview.data;
  const state = calendarTabState(data);

  return (
    <div className="flex flex-col gap-6">
      {/* Connecting a calendar books nothing by itself: the switch is on each agent (ADR 0050). */}
      <Alert variant="neutral">{t('bookingSwitchNotice')}</Alert>
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              <CalendarDays className="size-4 text-primary" aria-hidden /> {t('title')}
            </CardTitle>
            <CardDescription>{t('body')}</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          {state === 'unavailable' ? <p className="text-sm text-muted-foreground">{t('unavailable')}</p> : null}
          {state === 'not_connected' ? <NotConnected /> : null}
          {data.connection ? <Connected connection={data.connection} /> : null}
          {state === 'needs_reconnect' && data.connection ? <Reconnect connection={data.connection} /> : null}
          {(state === 'choose' || state === 'ready') && data.connection ? <CalendarChoice connection={data.connection} /> : null}
        </CardContent>
      </Card>
      <BookingSettingsCard calendar={data} />
      <AppointmentsCard />
    </div>
  );
}

/** One message for Google's redirect back, then the parameter goes so a reload does not repeat it. */
function useConnectReturn() {
  const t = useTranslations('dashboard.settings.calendar.returned');
  const queryClient = useQueryClient();
  const [params, setParams] = useUrlQuery();
  const handled = React.useRef(false);
  const outcome = calendarReturn(params.get('google'));

  React.useEffect(() => {
    if (handled.current || !params.has('google')) return;
    handled.current = true;
    if (outcome) {
      track('calendar_connect_returned', { outcome });
      if (outcome === 'connected') {
        queryClient.setQueryData(NOT_REVOKED_KEY, false);
        toast.success(t('connected'));
      } else toast.error(t(outcome));
      void queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY });
      void queryClient.invalidateQueries({ queryKey: LIST_KEY });
    }
    setParams((next) => next.delete('google'), 'replace');
  }, [outcome, params, queryClient, setParams, t]);
}

/**
 * Starts the consent flow. `MFA_REQUIRED` (owners and admins of a workspace holding money,
 * ADR 0036) gets the step-up link instead of a bare error.
 */
function useConnect() {
  const tc = useTranslations();
  const api = useApi();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = React.useState(false);

  // Back from Google's consent screen restores this page from the back/forward cache with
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
    setNeedsMfa(false);
    try {
      const { url } = await startGoogleCalendarConnect(api);
      track('calendar_connect_started', { reconnect });
      window.location.assign(url);
      // Stay busy: the page is being replaced.
    } catch (e) {
      if (isApiError(e, 'MFA_REQUIRED')) setNeedsMfa(true);
      else setError(errorMessage(e, tc));
      setBusy(false);
    }
  }
  return { connect, busy, error, needsMfa };
}

function ConnectProblems({ error, needsMfa }: { error: string | null; needsMfa: boolean }) {
  const t = useTranslations('dashboard.settings.calendar');
  return (
    <>
      {error ? <Alert variant="danger">{error}</Alert> : null}
      {needsMfa ? (
        <Alert
          variant="warning"
          title={t('mfaTitle')}
          actions={
            <Button size="sm" asChild>
              <Link href={withNext(routes.mfa, currentPathWithQuery())}>{t('mfaAction')}</Link>
            </Button>
          }
        >
          {t('mfaBody')}
        </Alert>
      ) : null}
    </>
  );
}

function NotConnected() {
  const t = useTranslations('dashboard.settings.calendar');
  const ts = useTranslations('dashboard.settings');
  const { canAdmin } = useRole();
  const { connect, busy, error, needsMfa } = useConnect();
  const [notRevoked] = useNotRevokedFlag();

  return (
    <div className="flex flex-col gap-4">
      {notRevoked ? <NotRevokedNotice /> : null}
      <p className="text-sm font-medium text-foreground">{t('notConnected')}</p>
      {/* Google's consent screen names these three; saying them first means no surprise there. */}
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted-foreground">{t('permissions.title')}</p>
        <ul className="ms-5 list-disc text-sm text-muted-foreground">
          <li>{t('permissions.freebusy')}</li>
          <li>{t('permissions.events')}</li>
          <li>{t('permissions.list')}</li>
        </ul>
      </div>
      <ConnectProblems error={error} needsMfa={needsMfa} />
      {canAdmin ? (
        <div>
          <Button onClick={() => void connect(false)} loading={busy} disabled={busy}>
            {t('connect')}
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{ts('adminOnly')}</p>
      )}
    </div>
  );
}

function Connected({ connection }: { connection: CalendarConnection }) {
  const t = useTranslations('dashboard.settings.calendar');
  const tz = useWorkspace().workspace?.timezone;
  const date = formatDate(connection.connected_at, tz);
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm font-medium text-foreground">
        {connection.account_email ? t.rich('connectedAs', { account: connection.account_email, b: (chunks) => <span dir="ltr" className="[overflow-wrap:anywhere]">{chunks}</span> }) : t('connectedNoAccount')}
      </p>
      <p className="text-sm text-muted-foreground">{connection.connected_by ? t('connectedBy', { name: connection.connected_by, date }) : t('connectedOn', { date })}</p>
    </div>
  );
}

function Reconnect({ connection }: { connection: CalendarConnection }) {
  const t = useTranslations('dashboard.settings.calendar');
  const ts = useTranslations('dashboard.settings');
  const { canAdmin } = useRole();
  const { connect, busy, error, needsMfa } = useConnect();
  return (
    <div className="flex flex-col gap-4">
      <Alert
        variant="warning"
        title={t('reconnectTitle')}
        actions={
          canAdmin ? (
            <Button size="sm" onClick={() => void connect(true)} loading={busy} disabled={busy}>
              {t('reconnect')}
            </Button>
          ) : undefined
        }
      >
        {t('reconnectBody')}
        {canAdmin ? null : <span className="mt-1 block">{ts('adminOnly')}</span>}
      </Alert>
      <ConnectProblems error={error} needsMfa={needsMfa} />
      {canAdmin ? <DisconnectButton account={connection.account_email} /> : null}
    </div>
  );
}

function CalendarChoice({ connection }: { connection: CalendarConnection }) {
  const t = useTranslations('dashboard.settings.calendar');
  const { canAdmin } = useRole();
  const chosen = connection.calendar;

  return (
    <div className="flex flex-col gap-4 border-t border-border pt-4">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold text-foreground">{t('chooseTitle')}</h3>
        <p className="text-sm text-muted-foreground">{canAdmin ? t('chooseBody') : chosen ? t('chosenReadOnly', { name: chosen.name }) : t('noneChosenReadOnly')}</p>
      </div>
      {canAdmin ? <CalendarPicker chosenId={chosen?.id ?? null} /> : null}
      {canAdmin ? <DisconnectButton account={connection.account_email} /> : null}
    </div>
  );
}

function CalendarPicker({ chosenId }: { chosenId: string | null }) {
  const t = useTranslations('dashboard.settings.calendar');
  const tc = useTranslations();
  const api = useApi();
  const queryClient = useQueryClient();
  const list = useListGoogleCalendars(api, { staleTime: 60_000 });
  const [picked, setPicked] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // The list is read from Google now: a refused grant shows up here first. Re-reading the
  // overview flips the tab to "Connect again" instead of leaving an error under a stale state.
  const refused = list.isError && isApiError(list.error, 'CALENDAR_RECONNECT_REQUIRED');
  React.useEffect(() => {
    if (refused) void queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY });
  }, [refused, queryClient]);

  if (list.isPending) return <Skeleton className="h-28 w-full" aria-busy />;
  if (list.isError) return <LoadError compact title={t('listFailed')} error={list.error} onRetry={() => void list.refetch()} />;
  const items = sortCalendars(list.data.items);
  if (items.length === 0) {
    return (
      <EmptyState
        title={t('emptyTitle')}
        description={t('emptyBody')}
        action={
          <Button variant="outline" onClick={() => void list.refetch()} loading={list.isFetching}>
            {t('checkAgain')}
          </Button>
        }
      />
    );
  }

  const value = picked ?? initialCalendarChoice(items);
  const unchanged = value === chosenId;

  async function save() {
    if (!value) return;
    setSaving(true);
    setError(null);
    try {
      const next = await selectGoogleCalendar(api, { calendar_id: value });
      queryClient.setQueryData(OVERVIEW_KEY, next);
      await queryClient.invalidateQueries({ queryKey: LIST_KEY });
      setPicked(null);
      track('calendar_selected', { primary: items.find((c) => c.id === value)?.primary ?? false });
      toast.success(t('saved', { name: next.connection?.calendar?.name ?? '' }));
    } catch (e) {
      if (isApiError(e, 'CALENDAR_RECONNECT_REQUIRED')) void queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY });
      setError(errorMessage(e, tc));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <RadioGroup value={value ?? undefined} onValueChange={setPicked} aria-label={t('chooseTitle')} disabled={saving}>
        {items.map((c) => (
          <RadioCard
            key={c.id}
            value={c.id}
            title={<span dir="auto" className="[overflow-wrap:anywhere]">{c.name}</span>}
            description={
              [c.primary ? t('primary') : null, c.timezone ? t('timezone', { zone: c.timezone }) : null].filter(Boolean).join(' · ') || undefined
            }
          />
        ))}
      </RadioGroup>
      {error ? <Alert variant="danger">{error}</Alert> : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => void save()} loading={saving} disabled={saving || !value || unchanged}>
          {t('save')}
        </Button>
        {!chosenId ? <p className="text-sm text-muted-foreground">{t('noneChosen')}</p> : null}
      </div>
    </div>
  );
}

/**
 * Whether the last disconnect could not tell Google. Kept in the query cache, not component
 * state, because the disconnect unmounts the component that knew and mounts `NotConnected`.
 */
const NOT_REVOKED_KEY = ['calendarNotRevoked'];
function useNotRevokedFlag(): [boolean, (value: boolean) => void] {
  const queryClient = useQueryClient();
  const [value, setValue] = React.useState<boolean>(() => queryClient.getQueryData<boolean>(NOT_REVOKED_KEY) ?? false);
  return [
    value,
    (next: boolean) => {
      queryClient.setQueryData(NOT_REVOKED_KEY, next);
      setValue(next);
    },
  ];
}

function NotRevokedNotice() {
  const t = useTranslations('dashboard.settings.calendar');
  return (
    <Alert
      variant="warning"
      title={t('notRevokedTitle')}
      actions={
        <Button size="sm" variant="outline" asChild>
          <a href={GOOGLE_ACCOUNT_CONNECTIONS_URL} target="_blank" rel="noopener noreferrer">
            {t('notRevokedAction')} <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </Button>
      }
    >
      {t('notRevokedBody')}
    </Alert>
  );
}

function DisconnectButton({ account }: { account: string | null }) {
  const t = useTranslations('dashboard.settings.calendar');
  const api = useApi();
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);
  const [, setNotRevoked] = useNotRevokedFlag();

  async function disconnect() {
    try {
      const res = await disconnectGoogleCalendar(api);
      track('calendar_disconnected', { revoked: res.revoked });
      setNotRevoked(!res.revoked);
      queryClient.setQueryData<CalendarOverview>(OVERVIEW_KEY, (prev) => (prev ? { ...prev, connection: null } : prev));
      queryClient.removeQueries({ queryKey: LIST_KEY });
      toast.success(t('disconnected'));
    } catch (e) {
      // Already gone (another tab, another admin): show the page as it is now. The dialog shows the error.
      if (isApiError(e, 'CALENDAR_NOT_CONNECTED')) await queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY });
      throw e;
    }
  }

  return (
    <div className="border-t border-border pt-4">
      <Button variant="outline" onClick={() => setOpen(true)}>
        {t('disconnect')}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t('disconnectTitle')}
        description={account ? t.rich('disconnectBody', { account, b: (chunks) => <span dir="ltr" className="[overflow-wrap:anywhere]">{chunks}</span> }) : t('disconnectBodyNoAccount')}
        consequences={[t('disconnectKeep'), t('disconnectAgain')]}
        confirmLabel={t('disconnectConfirm')}
        destructive
        onConfirm={disconnect}
      />
    </div>
  );
}

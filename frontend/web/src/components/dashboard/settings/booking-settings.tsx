'use client';

import { isApiError, saveBookingSettings, useApi, useGetBookingAvailability, useGetBookingSettings } from '@portal/api-client';
import type { BookingSettings, BookingSettingsResponse, BusinessHours, CalendarOverview, Weekday } from '@portal/schemas';
import { hoursProblems } from '@portal/schemas';
import { Alert, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Skeleton, toast } from '@portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { track } from '@/src/analytics/posthog';
import { HoursOverridesEditor } from '@/src/components/dashboard/hours-overrides';
import { LoadError } from '@/src/components/dashboard/query-states';
import { HoursEditor } from '@/src/components/wizard/hours-editor';
import {
  BUFFER_OPTIONS, DAYS_AHEAD_OPTIONS, LENGTH_OPTIONS, NOTICE_OPTIONS, bookingFormProblem, calendarZoneMismatch, durationParts, freeDays, freeTimesReadiness, optionsWith, startsPreview,
} from '@/src/dashboard/booking-view';
import { activeIntlLocale } from '@/src/i18n';
import { timezoneLabel } from '@/src/lib/countries';
import { errorMessage } from '@/src/lib/errors';
import { formatDayLabel, formatTime } from '@/src/lib/format';
import { currentPathWithQuery } from '@/src/lib/query-string';
import { routes, withNext } from '@/src/routes';
import { useRole } from '@/src/workspace/use-role';

const SETTINGS_KEY = ['getBookingSettings'];
const AVAILABILITY_KEY = ['getBookingAvailability'];
const FREE_TIMES_DAYS = 7;

/** A weekday's full name in the portal language. 4 Jan 2027 is a Monday. */
const WEEKDAY_INDEX: Record<Weekday, number> = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };
function weekdayName(day: Weekday): string {
  return new Intl.DateTimeFormat(activeIntlLocale(), { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2027, 0, 4 + WEEKDAY_INDEX[day])));
}
/** A run of times with the portal language's own separator (`،` in Arabic). */
const listOf = (items: string[]) => new Intl.ListFormat(activeIntlLocale(), { style: 'short', type: 'unit' }).format(items);
/** `HH:MM` as the portal language writes a time of day. */
const clockTime = (hhmm: string) => formatTime(`2027-01-04T${hhmm}:00Z`, 'UTC');

/**
 * Settings → Calendar, second card (ADR 0052): how long an appointment lasts, the free
 * time around it, how soon and how far ahead it may be booked, and the hours it may fall
 * in. Every member reads it; saving is owner/admin, as the API enforces.
 *
 * Before a first save the API answers a proposal (`saved: false`); the form says so, and
 * nothing is bookable until it is saved.
 */
export function BookingSettingsCard({ calendar }: { calendar: CalendarOverview }) {
  const t = useTranslations('dashboard.settings.booking');
  const api = useApi();
  const query = useGetBookingSettings(api, { staleTime: 30_000 });

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>{query.data ? t('body', { zone: timezoneLabel(query.data.timezone) }) : t('bodyNoZone')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {query.isPending ? <Skeleton className="h-72 w-full" aria-busy /> : null}
        {query.isError ? <LoadError compact title={t('loadFailed')} error={query.error} onRetry={() => void query.refetch()} /> : null}
        {query.data ? (
          <>
            <ZoneMismatch workspaceZone={query.data.timezone} calendar={calendar} />
            {/* Keyed on the saved copy: a save, or another admin's change arriving, restarts the form from it. */}
            <BookingForm key={query.data.updated_at ?? 'proposal'} data={query.data} />
            <FreeTimes saved={query.data.saved} timezone={query.data.timezone} calendar={calendar} />
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

function BookingForm({ data }: { data: BookingSettingsResponse }) {
  const t = useTranslations('dashboard.settings.booking');
  const ts = useTranslations('dashboard.settings');
  const tc = useTranslations();
  const api = useApi();
  const queryClient = useQueryClient();
  const { canAdmin } = useRole();
  const [draft, setDraft] = React.useState<BookingSettings>(data.settings);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = React.useState(false);

  const disabled = !canAdmin || busy;
  const dirty = !data.saved || JSON.stringify(draft) !== JSON.stringify(data.settings);
  const problem = bookingFormProblem(draft);
  const preview = React.useMemo(() => startsPreview(draft, data.timezone, new Date()), [draft, data.timezone]);
  const set = (patch: Partial<BookingSettings>) => setDraft((current) => ({ ...current, ...patch }));
  // The shared editors speak `BusinessHours`; booking hours are that shape without a zone of their own.
  const setHours = (next: BusinessHours) => set({ hours: { days: next.days, closed_dates: next.closed_dates, ...(next.date_overrides ? { date_overrides: next.date_overrides } : {}) } });

  function duration(minutes: number): string {
    const parts = durationParts(minutes);
    return parts.unit === 'hoursMinutes' ? t('duration.hoursMinutes', { h: parts.h, m: parts.m }) : t(`duration.${parts.unit}`, { n: parts.n });
  }

  async function save() {
    setBusy(true);
    setError(null);
    setNeedsMfa(false);
    try {
      const next = await saveBookingSettings(api, draft);
      queryClient.setQueryData(SETTINGS_KEY, next);
      // The free times follow from what was just saved.
      queryClient.removeQueries({ queryKey: AVAILABILITY_KEY });
      track('booking_settings_saved', {
        appointment_minutes: next.settings.appointment_minutes,
        buffer_before_minutes: next.settings.buffer_before_minutes,
        buffer_after_minutes: next.settings.buffer_after_minutes,
        days_open: Object.values(next.settings.hours.days).filter((intervals) => intervals && intervals.length > 0).length,
        first_save: !data.saved,
      });
      toast.success(t('saved'));
    } catch (e) {
      if (isApiError(e, 'MFA_REQUIRED')) setNeedsMfa(true);
      else setError(errorMessage(e, tc));
    } finally {
      setBusy(false);
    }
  }

  const select = (id: string, value: number, options: readonly number[], onChange: (next: number) => void, label: (minutes: number) => string) => (
    <Select value={String(value)} onValueChange={(v) => onChange(Number(v))} disabled={disabled}>
      {/* A thumb-sized target on a phone; the kit's own height from `sm` up. */}
      <SelectTrigger id={id} className="h-11 cursor-pointer sm:h-10">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {optionsWith(options, value).map((option) => (
          <SelectItem key={option} value={String(option)}>
            {label(option)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  const gap = (minutes: number) => (minutes === 0 ? t('duration.none') : duration(minutes));

  return (
    <div className="flex flex-col gap-6">
      {data.saved ? null : <Alert variant="neutral">{canAdmin ? t('proposal') : t('proposalReadOnly')}</Alert>}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field id="bk-length" label={t('length')}>
          {select('bk-length', draft.appointment_minutes, LENGTH_OPTIONS, (v) => set({ appointment_minutes: v }), duration)}
        </Field>
        <Field id="bk-before" label={t('bufferBefore')} description={t('bufferBeforeHint')}>
          {select('bk-before', draft.buffer_before_minutes, BUFFER_OPTIONS, (v) => set({ buffer_before_minutes: v }), gap)}
        </Field>
        <Field id="bk-after" label={t('bufferAfter')} description={t('bufferAfterHint')}>
          {select('bk-after', draft.buffer_after_minutes, BUFFER_OPTIONS, (v) => set({ buffer_after_minutes: v }), gap)}
        </Field>
        <Field id="bk-notice" label={t('notice')} description={t('noticeHint')}>
          {select('bk-notice', draft.min_notice_minutes, NOTICE_OPTIONS, (v) => set({ min_notice_minutes: v }), (m) => (m === 0 ? t('noticeNone') : t('noticeOption', { duration: duration(m) })))}
        </Field>
        <Field id="bk-ahead" label={t('daysAhead')} description={t('daysAheadHint')}>
          {select('bk-ahead', draft.max_days_ahead, DAYS_AHEAD_OPTIONS, (v) => set({ max_days_ahead: v }), (days) => t('daysAheadOption', { n: days }))}
        </Field>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-semibold text-foreground">{t('hoursTitle')}</h3>
          <p className="text-sm text-muted-foreground">{t('hoursBody')}</p>
        </div>
        <HoursEditor value={draft.hours} onChange={setHours} disabled={disabled} />
        <HoursOverridesEditor value={draft.hours} onChange={setHours} disabled={disabled} workspaceTimeZone={data.timezone} />
      </div>

      {/* What the numbers above do to a day, worked out by the same function the agent's answer uses. */}
      {problem === null && preview ? (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {preview.more > 0
            ? t('previewMore', { day: weekdayName(preview.weekday), times: listOf(preview.times.map(clockTime)), more: preview.more })
            : t('preview', { day: weekdayName(preview.weekday), times: listOf(preview.times.map(clockTime)) })}
        </p>
      ) : null}

      {/* The hours editor above already names an hours problem day by day; saying it twice helps nobody. */}
      {problem && !(problem === 'hours' && hoursProblems(draft.hours).length > 0) ? <Alert variant="warning">{t(`problems.${problem}`)}</Alert> : null}
      {error ? <Alert variant="danger">{error}</Alert> : null}
      {needsMfa ? (
        <Alert
          variant="warning"
          actions={
            <Button size="sm" asChild>
              <Link href={withNext(routes.mfa, currentPathWithQuery())}>{t('mfaAction')}</Link>
            </Button>
          }
        >
          {tc('errors.MFA_REQUIRED')}
        </Alert>
      ) : null}

      {canAdmin ? (
        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border pt-4">
          {data.saved && dirty && !busy ? <span className="text-xs text-muted-foreground">{tc('common.unsavedChanges')}</span> : null}
          <Button onClick={() => void save()} loading={busy} disabled={busy || !dirty || problem !== null}>
            {t('save')}
          </Button>
        </div>
      ) : (
        <p className="border-t border-border pt-4 text-sm text-muted-foreground">{ts('adminOnly')}</p>
      )}
    </div>
  );
}

/**
 * The free times a caller would be offered in the next seven days, read from the calendar
 * when asked for: it is a request to Google, so it is not made on every visit to the tab.
 */
/** All-day events follow the calendar's clock, not the workspace's: say so when the two differ. */
function ZoneMismatch({ workspaceZone, calendar }: { workspaceZone: string; calendar: CalendarOverview }) {
  const t = useTranslations('dashboard.settings.booking.zoneMismatch');
  const calendarZone = calendarZoneMismatch(workspaceZone, calendar);
  if (!calendarZone) return null;
  return (
    <Alert variant="warning" title={t('title')}>
      {t('body', { calendar: timezoneLabel(calendarZone), workspace: timezoneLabel(workspaceZone) })}
    </Alert>
  );
}

function FreeTimes({ saved, timezone, calendar }: { saved: boolean; timezone: string; calendar: CalendarOverview }) {
  const t = useTranslations('dashboard.settings.booking.free');
  const api = useApi();
  const queryClient = useQueryClient();
  const readiness = freeTimesReadiness(saved, calendar);
  const [asked, setAsked] = React.useState(false);
  const query = useGetBookingAvailability(api, { days: FREE_TIMES_DAYS }, { enabled: asked && readiness === 'ready', staleTime: 0, retry: false });

  // A grant Google refused shows here first: re-reading the overview flips the card above to "Connect again".
  const refused = query.isError && (isApiError(query.error, 'CALENDAR_RECONNECT_REQUIRED') || isApiError(query.error, 'CALENDAR_NOT_SELECTED'));
  React.useEffect(() => {
    if (refused) void queryClient.invalidateQueries({ queryKey: ['getCalendar'] });
  }, [refused, queryClient]);

  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set());
  const toggleDay = (date: string, open: boolean) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.add(date);
      else next.delete(date);
      return next;
    });
  const days = query.data ? freeDays(query.data, undefined, expanded) : [];
  const loading = asked && readiness === 'ready' && query.isFetching;

  return (
    <section className="flex flex-col gap-4 border-t border-border pt-4" aria-labelledby="bk-free-title">
      <div className="flex flex-col gap-1">
        <h3 id="bk-free-title" className="text-sm font-semibold text-foreground">
          {t('title', { n: FREE_TIMES_DAYS })}
        </h3>
        <p className="text-sm text-muted-foreground">{readiness === 'ready' ? t('body') : t(`blocked.${readiness}`)}</p>
      </div>

      {readiness === 'ready' ? (
        <>
          {loading && !query.data ? <Skeleton className="h-32 w-full" aria-busy /> : null}
          {query.isError && !loading ? <LoadError compact title={t('failed')} error={query.error} onRetry={() => void query.refetch()} /> : null}
          {query.data && !query.isError ? (
            days.length > 0 ? (
              <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                {days.map((day) => (
                  <li key={day.date} className="flex flex-col gap-1 px-3 py-2.5 sm:flex-row sm:gap-4">
                    <span className="w-32 shrink-0 text-sm font-medium text-foreground">{formatDayLabel(day.date, 'weekday')}</span>
                    <span className="text-sm text-muted-foreground">
                      {listOf(day.starts.map((start) => formatTime(start, timezone)))}
                      {day.more > 0 || day.collapsible ? (
                        <>
                          {' '}
                          <button
                            type="button"
                            className="font-medium text-primary hover:underline"
                            aria-expanded={day.collapsible}
                            onClick={() => toggleDay(day.date, !day.collapsible)}
                          >
                            {day.collapsible ? t('fewer') : t('more', { n: day.more })}
                          </button>
                        </>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <Alert variant="neutral" title={t('noneTitle', { n: FREE_TIMES_DAYS })}>
                {t('noneBody')}
              </Alert>
            )
          ) : null}
          <div>
            <Button
              variant="outline"
              loading={loading}
              disabled={loading}
              onClick={() => {
                track('booking_free_times_checked', { again: asked });
                if (asked) void query.refetch();
                else setAsked(true);
              }}
            >
              {asked ? t('again') : t('check')}
            </Button>
          </div>
        </>
      ) : null}
    </section>
  );
}

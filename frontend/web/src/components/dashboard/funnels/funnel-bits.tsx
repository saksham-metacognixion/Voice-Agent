'use client';

import { useApi, useListFunnels } from '@portal/api-client';
import type { FunnelResponse, FunnelsResponse } from '@portal/schemas';
import { Alert, Badge } from '@portal/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import * as React from 'react';

/** One read for the list and the builder: the funnels, the plan's limits and what is used. */
export function useFunnels() {
  const api = useApi();
  return useListFunnels(api, { staleTime: 10_000 });
}

/**
 * Every funnel write answers the whole funnel. This puts that answer where the list and the
 * builder read from, then re-reads: a write to one funnel can move another's default flag.
 */
export function useFunnelCache(): (funnel: FunnelResponse) => void {
  const queryClient = useQueryClient();
  return React.useCallback(
    (funnel: FunnelResponse) => {
      queryClient.setQueriesData<FunnelsResponse>({ queryKey: ['listFunnels'] }, (old) =>
        old ? { ...old, funnels: old.funnels.some((f) => f.id === funnel.id) ? old.funnels.map((f) => (f.id === funnel.id ? funnel : f)) : [...old.funnels, funnel] } : old,
      );
      void queryClient.invalidateQueries({ queryKey: ['listFunnels'] });
      void queryClient.invalidateQueries({ queryKey: ['getFunnelPlaybook'] });
    },
    [queryClient],
  );
}

export function StageTypeBadge({ type }: { type: 'open' | 'won' | 'lost' }) {
  const t = useTranslations('dashboard.funnels.stageType');
  if (type === 'open') return null;
  return <Badge variant={type === 'won' ? 'success' : 'outline'}>{t(type)}</Badge>;
}

/**
 * Time rules and automatic hand-offs are saved by this screen and run by jobs that do not
 * exist yet (ADR 0053 §14). Said wherever one is edited, so a saved rule is never read as a
 * working one.
 */
export function NotRunningYet({ what }: { what: 'timeRule' | 'handoff' }) {
  const t = useTranslations('dashboard.funnels.notRunning');
  return (
    <Alert variant="warning" title={t('title')}>
      {t(what)}
    </Alert>
  );
}

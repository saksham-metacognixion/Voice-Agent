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
 * A stage's "hand off" call behaviour is saved by this screen and run by the rules engine,
 * which does not exist yet (CRM §14.2). Said where it is chosen, so a saved choice is never
 * read as a working one. Time rules, funnel hand-off rules and a stuck rule's hand-off run
 * (ADR 0053 §15).
 */
export function NotRunningYet() {
  const t = useTranslations('dashboard.funnels.notRunning');
  return (
    <Alert variant="warning" title={t('title')}>
      {t('callBehaviour')}
    </Alert>
  );
}

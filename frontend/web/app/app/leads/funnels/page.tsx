'use client';

import * as React from 'react';
import { FunnelBuilder } from '@/src/components/dashboard/funnels/funnel-builder';
import { FunnelsList } from '@/src/components/dashboard/funnels/funnels-list';
import { setParam, useUrlQuery } from '@/src/lib/use-url-query';

/**
 * C6 Funnels (CRM §10). `/app/leads/funnels/` is the list; `?id=` is the builder for one
 * funnel (the spec's `/app/leads/funnels/[id]`, flattened for the static export like D3),
 * with `?stage=` naming the stage open in the editor.
 */
export default function FunnelsPage() {
  const [params, setParams] = useUrlQuery();
  const id = params.get('id');
  // Braces matter: Chrome's `scrollTo` returns a Promise, and an effect must return nothing but a clean-up.
  React.useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [id]);

  if (!id) {
    return (
      <FunnelsList
        onOpen={(funnelId) =>
          setParams((next) => {
            next.delete('stage');
            next.set('id', funnelId);
          })
        }
      />
    );
  }
  return (
    <FunnelBuilder
      key={id}
      id={id}
      stageId={params.get('stage')}
      onStage={(stageId) => setParams((next) => setParam(next, 'stage', stageId), 'replace')}
      onBack={() =>
        setParams((next) => {
          next.delete('id');
          next.delete('stage');
        })
      }
    />
  );
}

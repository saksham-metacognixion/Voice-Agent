'use client';

import { useApi, useGetFlags } from '@portal/api-client';
import { LeadsList } from '@/src/components/dashboard/leads/leads-list';
import { showIntegrationsTab } from '@/src/dashboard/automations-view';
import { useRole } from '@/src/workspace/use-role';

/**
 * `/app/leads/`: every lead of the workspace in one list (CRM §10). The C1 board will take
 * this address; the workflows (C6) are at `/app/leads/funnels/`.
 */
export default function LeadsPage() {
  const api = useApi();
  const { canAdmin } = useRole();
  const flags = useGetFlags(api, { staleTime: 60_000 }).data?.flags;
  return <LeadsList canImport={showIntegrationsTab(canAdmin, flags)} />;
}

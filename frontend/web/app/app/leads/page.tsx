'use client';

import { useRouter } from 'next/navigation';
import * as React from 'react';
import { routes } from '@/src/routes';

/**
 * `/app/leads/` is the C1 board's address (CRM §10). The board is not built yet, so this
 * sends the person to the funnels list; replace this page with the board when it exists
 * (ADR 0053 §14).
 */
export default function LeadsPage() {
  const router = useRouter();
  React.useEffect(() => {
    router.replace(routes.app.leadFunnels);
  }, [router]);
  return null;
}

'use client';

import { useApi, useGetFlags } from '@portal/api-client';
import { PageLoader, Tabs, TabsContent, TabsList, TabsTrigger } from '@portal/ui';
import { useTranslations } from 'next-intl';
import { NotificationsTab, PrivacyTab, SecurityTab } from '@/src/components/dashboard/settings/account-tabs';
import { AuditTab } from '@/src/components/dashboard/settings/audit-tab';
import { CalendarTab } from '@/src/components/dashboard/settings/calendar-tab';
import { AutomationsCard } from '@/src/components/dashboard/settings/automations-card';
import { OutboundTab } from '@/src/components/dashboard/settings/outbound-tab';
import { TeamTab } from '@/src/components/dashboard/settings/team-tab';
import { WorkspaceTab } from '@/src/components/dashboard/settings/workspace-tab';
import { PageHeader } from '@/src/components/shell/portal-shell';
import { showIntegrationsTab } from '@/src/dashboard/automations-view';
import { setParam, useUrlQuery } from '@/src/lib/use-url-query';
import { SETTINGS_TABS, type SettingsTab } from '@/src/routes';
import { useRole } from '@/src/workspace/use-role';
import { useWorkspace } from '@/src/workspace/workspace-provider';

/**
 * D6 Settings (spec p. 39): Workspace · Team · Notifications · Security · Data &
 * privacy · Outbound calling (D18) · Calendar (ADR 0051) · Integrations · Audit log.
 * `/app/settings/*` in the spec; one page with `?tab=` in the export. The audit log is
 * owner/admin only; Integrations is owner/admin with the `integrations` or `leads` flag on. Every member can
 * read the outbound and calendar tabs.
 */
export default function SettingsPage() {
  const t = useTranslations('dashboard.settings');
  const ws = useWorkspace();
  const { canAdmin } = useRole();
  const api = useApi();
  const flags = useGetFlags(api, { staleTime: 60_000 }).data?.flags;
  const integrations = showIntegrationsTab(canAdmin, flags);
  const [params, setParams] = useUrlQuery();
  const tabs = SETTINGS_TABS.filter((tab) => (tab === 'audit' ? canAdmin : tab === 'integrations' ? integrations : true));
  const requested = params.get('tab');
  const active: SettingsTab = (tabs as readonly string[]).includes(requested ?? '') ? (requested as SettingsTab) : 'workspace';
  const workspace = ws.workspace;

  return (
    <>
      <PageHeader title={t('title')} />
      {!workspace ? (
        <PageLoader />
      ) : (
        <Tabs
          value={active}
          onValueChange={(v) =>
            setParams((next) => {
              setParam(next, 'tab', v === 'workspace' ? null : v);
              // An open app of the Integrations catalogue belongs to that tab.
              next.delete('app');
            }, 'replace')
          }
        >
          <TabsList aria-label={t('tabs.label')}>
            {tabs.map((key) => (
              <TabsTrigger key={key} value={key}>
                {t(`tabs.${key}`)}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="workspace">
            <WorkspaceTab workspace={workspace} />
          </TabsContent>
          <TabsContent value="team">
            <TeamTab />
          </TabsContent>
          <TabsContent value="notifications">
            <NotificationsTab />
          </TabsContent>
          <TabsContent value="security">
            <SecurityTab />
          </TabsContent>
          <TabsContent value="privacy">
            <PrivacyTab workspace={workspace} />
          </TabsContent>
          <TabsContent value="outbound">
            <OutboundTab />
          </TabsContent>
          <TabsContent value="calendar">
            <CalendarTab />
          </TabsContent>
          {integrations ? (
            <TabsContent value="integrations">
              <AutomationsCard />
            </TabsContent>
          ) : null}
          {canAdmin ? (
            <TabsContent value="audit">
              <AuditTab />
            </TabsContent>
          ) : null}
        </Tabs>
      )}
    </>
  );
}

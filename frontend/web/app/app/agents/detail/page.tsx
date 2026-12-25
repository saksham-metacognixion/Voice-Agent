'use client';

import { isApiError, useApi, useGetAgent } from '@portal/api-client';
import { roleAtLeast } from '@portal/schemas';
import { Button, ErrorState, PageLoader, Tabs, TabsContent, TabsList, TabsTrigger } from '@portal/ui';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { BriefTab } from '@/src/components/dashboard/agent/brief-tab';
import { KnowledgeTab } from '@/src/components/dashboard/agent/knowledge-tab';
import { NoNumberNotice } from '@/src/components/dashboard/agent/no-number-notice';
import { OverviewTab } from '@/src/components/dashboard/agent/overview-tab';
import { PromptTab } from '@/src/components/dashboard/agent/prompt-tab';
import { PublishBar } from '@/src/components/dashboard/agent/publish-bar';
import { SettingsTab } from '@/src/components/dashboard/agent/settings-tab';
import { TestTab } from '@/src/components/dashboard/agent/test-tab';
import { WebsiteTab } from '@/src/components/dashboard/agent/website-tab';
import { VersionsTab } from '@/src/components/dashboard/agent/versions-tab';
import { VoiceTab } from '@/src/components/dashboard/agent/voice-tab';
import { AgentStatusBadge, TierBadge } from '@/src/components/dashboard/status-badges';
import { TemplateBadge } from '@/src/components/wizard/template-context';
import { PageHeader } from '@/src/components/shell/portal-shell';
import { versionWord } from '@/src/dashboard/version-word';
import { useDashboardLive } from '@/src/dashboard/use-dashboard-live';
import { errorMessage } from '@/src/lib/errors';
import { useUrlQuery } from '@/src/lib/use-url-query';
import { AGENT_TABS, routes, type AgentTab } from '@/src/routes';
import { useWorkspace } from '@/src/workspace/workspace-provider';

/**
 * D3 agent configuration (spec pp. 35–36): `/app/agents/detail/?id=&tab=` — the spec's
 * `/app/agents/[id]/*`, flattened for the static export. Eight tabs over one
 * `GET /agents/:id`; the tab is in the URL so a link lands on it and the back button
 * walks tabs. The `agent:{id}` SSE topic refreshes the agent after a generation, a
 * patch, a publish or a pause from anywhere.
 */
export default function AgentDetailPage() {
  const t = useTranslations();
  const ta = useTranslations('dashboard.agents');
  const api = useApi();
  const ws = useWorkspace();
  const [params, setParams] = useUrlQuery();
  const id = params.get('id');
  const tabParam = params.get('tab');
  const tab: AgentTab = (AGENT_TABS as readonly string[]).includes(tabParam ?? '') ? (tabParam as AgentTab) : 'overview';
  const agent = useGetAgent(api, { id: id ?? '' }, { enabled: Boolean(id), staleTime: 10_000 });
  useDashboardLive();

  const role = ws.workspace?.role ?? 'viewer';
  const canEdit = roleAtLeast(role, 'editor');
  const canAdmin = roleAtLeast(role, 'admin');

  // The Advanced editor stays mounted once opened, hidden while another tab is shown, so
  // a tab switch never throws unsaved script edits away (QA-024); its dirty state is
  // lifted here so Publish waits for a save rather than publishing the last saved
  // version under the person's eyes (QA-025). Leaving the page asks (`useLeaveGuard`).
  const [promptOpened, setPromptOpened] = React.useState(tab === 'prompt');
  const [promptDirty, setPromptDirty] = React.useState(false);
  React.useEffect(() => {
    if (tab === 'prompt') setPromptOpened(true);
  }, [tab]);

  const setTab = (next: string) => {
    setParams((q) => {
      if (next === 'overview') q.delete('tab');
      else q.set('tab', next);
    });
  };

  if (!id) {
    return <ErrorState title={ta('detail.missing')} action={<Button asChild variant="outline"><Link href={routes.app.agents}>{ta('detail.back')}</Link></Button>} />;
  }
  if (agent.isPending) return <PageLoader label={t('common.loading')} />;
  if (agent.isError) {
    return (
      <ErrorState
        title={isApiError(agent.error, 'NOT_FOUND') ? ta('detail.notFound') : t('errors.loadFailed')}
        description={isApiError(agent.error, 'NOT_FOUND') ? undefined : errorMessage(agent.error, t)}
        action={
          <div className="flex gap-2">
            <Button variant="outline" asChild>
              <Link href={routes.app.agents}>{ta('detail.back')}</Link>
            </Button>
            {!isApiError(agent.error, 'NOT_FOUND') ? <Button onClick={() => void agent.refetch()}>{t('common.retry')}</Button> : null}
          </div>
        }
      />
    );
  }
  const data = agent.data;

  return (
    <>
      <div className="flex flex-col gap-2">
        <Link href={routes.app.agents} className="inline-flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-3.5" aria-hidden /> {ta('detail.back')}
        </Link>
        <PageHeader
          title={
            <span className="flex flex-wrap items-center gap-2">
              {data.name}
              <TemplateBadge agent={data} />
              <TierBadge tier={data.draft?.settings.tier ?? data.tier} />
              <AgentStatusBadge agent={data} />
            </span>
          }
          description={ta(versionWord(data.status) === 'live' ? 'detail.subtitle' : 'detail.subtitlePublished', { live: data.published_version ? `v${data.published_version}` : ta('notPublished'), draft: data.draft_version ? `v${data.draft_version}` : '–' })}
        />
      </div>

      <NoNumberNotice agent={data} />

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label={ta('detail.tabs')}>
          {AGENT_TABS.map((key) => (
            <TabsTrigger key={key} value={key}>
              {ta(`tabs.${key}`)}
              {key === 'prompt' && promptDirty ? <span className="ms-1.5 inline-block size-1.5 rounded-full bg-warning" role="img" aria-label={t('common.unsaved')} /> : null}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview">{tab === 'overview' ? <OverviewTab agent={data} /> : null}</TabsContent>
        <TabsContent value="brief">{tab === 'brief' ? <BriefTab key={data.draft?.version_no ?? 'none'} agent={data} canEdit={canEdit} /> : null}</TabsContent>
        <TabsContent value="prompt" forceMount className="data-[state=inactive]:hidden">
          {promptOpened ? <PromptTab agent={data} canEdit={canEdit} onDirtyChange={setPromptDirty} /> : null}
        </TabsContent>
        <TabsContent value="voice">{tab === 'voice' ? <VoiceTab key={data.draft?.version_no ?? 'none'} agent={data} canEdit={canEdit} /> : null}</TabsContent>
        <TabsContent value="knowledge">{tab === 'knowledge' ? <KnowledgeTab agent={data} canEdit={canEdit} /> : null}</TabsContent>
        <TabsContent value="test">{tab === 'test' ? <TestTab agent={data} canEdit={canEdit} /> : null}</TabsContent>
        <TabsContent value="website">{tab === 'website' ? <WebsiteTab agent={data} canAdmin={canAdmin} /> : null}</TabsContent>
        <TabsContent value="versions">{tab === 'versions' ? <VersionsTab agent={data} canEdit={canEdit} /> : null}</TabsContent>
        <TabsContent value="settings">{tab === 'settings' ? <SettingsTab key={data.draft?.version_no ?? 'none'} agent={data} canEdit={canEdit} canAdmin={canAdmin} /> : null}</TabsContent>
      </Tabs>

      {/* On every tab, the Test tab included: the §7.2 chip lands here "with a Publish button" (ADR 0041). */}
      <PublishBar agent={data} canEdit={canEdit} editorDirty={promptDirty} discard={tab === 'overview'} />
    </>
  );
}

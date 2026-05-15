'use client';

import { useEffect } from 'react';
import { useQuery, useSubscription } from '@apollo/client';
import { use } from 'react';
import { MetricCard } from '@/components/messaging/metric-card';
import { MessageRow, type MessageSummary } from '@/components/messaging/message-row';
import { DeliverabilityCard } from '@/components/messaging/deliverability-card';
import { MESSAGE_UPDATED, PROJECT_BY_SLUG, PROJECT_OVERVIEW } from '@/lib/gql/queries';

interface OverviewMetrics {
  sent24h: number;
  delivered24h: number;
  failed24h: number;
  inbound24h: number;
  deliveryRatePct: number;
  spendUsd24h: number;
}

interface OverviewQuery {
  overviewMetrics: OverviewMetrics;
  messages: { items: MessageSummary[]; pageInfo: { hasMore: boolean; nextCursor?: string } };
}

interface ProjectQuery {
  project: { id: string; slug: string; name: string; env: string } | null;
}

export default function OverviewPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const { data: projectData } = useQuery<ProjectQuery>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const { data, loading, refetch } = useQuery<OverviewQuery>(PROJECT_OVERVIEW, {
    variables: { projectId },
    skip: !projectId,
    pollInterval: 30_000,
  });

  // Live updates — when a message status changes, just refetch the page.
  // Cheaper than splicing into the cache for a v0 dashboard; switch to cache
  // updates when a project regularly exceeds ~50k msg/min.
  const { data: liveEvent } = useSubscription<{ messageUpdated: MessageSummary }>(MESSAGE_UPDATED, {
    variables: { projectId },
    skip: !projectId,
  });
  useEffect(() => {
    if (liveEvent) refetch();
  }, [liveEvent, refetch]);

  if (!projectId) {
    return <div className="p-6 text-(--color-fg-muted)">Loading project…</div>;
  }
  if (loading || !data) {
    return <div className="p-6 text-(--color-fg-muted)">Loading metrics…</div>;
  }

  const m = data.overviewMetrics;
  return (
    <div className="space-y-6">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Overview</h1>
          <p className="text-sm text-(--color-fg-muted)">Last 24 hours · live</p>
        </div>
      </header>

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <MetricCard label="Sent" value={m.sent24h.toLocaleString()} />
        <MetricCard
          label="Delivered"
          value={m.delivered24h.toLocaleString()}
          hint={`${m.deliveryRatePct}% delivery rate`}
          trend={m.deliveryRatePct > 95 ? 'up' : m.deliveryRatePct < 90 ? 'down' : 'flat'}
        />
        <MetricCard label="Failed" value={m.failed24h.toLocaleString()} trend={m.failed24h > 0 ? 'down' : 'flat'} />
        <MetricCard label="Inbound" value={m.inbound24h.toLocaleString()} />
        <MetricCard
          label="Spend"
          value={`$${m.spendUsd24h.toFixed(2)}`}
          hint="USD, includes provider + platform fees"
        />
        <MetricCard label="Delivery rate" value={`${m.deliveryRatePct}%`} />
      </div>

      <DeliverabilityCard
        tenantId={tenant}
        projectId={projectId}
        basePath={`/${tenant}/${project}`}
      />

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        <header className="flex items-center justify-between p-4 border-b border-(--color-border)">
          <h2 className="text-base font-semibold">Recent messages</h2>
          <span className="text-xs text-(--color-fg-muted)">Updates live</span>
        </header>
        <div className="px-4">
          {data.messages.items.length === 0 ? (
            <p className="py-6 text-sm text-(--color-fg-muted)">
              No messages yet. Send your first one with{' '}
              <code className="rounded bg-(--color-bg-muted) px-1.5 py-0.5 text-xs">
                com0.messages.send(...)
              </code>
              .
            </p>
          ) : (
            data.messages.items.map((msg) => <MessageRow key={msg.id} message={msg} />)
          )}
        </div>
      </section>
    </div>
  );
}

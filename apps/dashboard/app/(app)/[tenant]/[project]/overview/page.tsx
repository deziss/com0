'use client';

import { useEffect } from 'react';
import { useQuery, useSubscription } from '@apollo/client';
import { use } from 'react';
import { MessageRow, type MessageSummary } from '@/components/messaging/message-row';
import { DeliverabilityCard } from '@/components/messaging/deliverability-card';
import { MESSAGE_UPDATED, PROJECT_BY_SLUG, PROJECT_OVERVIEW } from '@/lib/gql/queries';
import { AlertCircle, BarChart3, Inbox, Send, ShieldAlert, DollarSign, Activity } from 'lucide-react';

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

function SkeletonCard() {
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 shadow-sm animate-pulse">
      <div className="h-4 w-20 rounded bg-(--color-bg-muted)"></div>
      <div className="h-8 w-16 rounded bg-(--color-bg-muted) mt-1"></div>
    </div>
  );
}

function OverviewMetric({ label, value, icon: Icon, trend, hint }: { label: string, value: string | number, icon: any, trend?: 'up' | 'down' | 'flat', hint?: string }) {
  return (
    <div className="group flex flex-col gap-1 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 shadow-sm transition-all hover:shadow-md hover:border-(--color-border-hover)">
      <div className="flex items-center justify-between text-(--color-fg-muted)">
        <span className="text-xs font-semibold uppercase tracking-wider">{label}</span>
        <Icon className="size-4 opacity-50 group-hover:opacity-100 transition-opacity text-(--color-brand-600)" />
      </div>
      <div className="flex items-baseline gap-2 mt-2">
        <span className="text-3xl font-bold tracking-tight text-(--color-fg)">{value}</span>
      </div>
      {hint && (
        <p className="mt-2 text-xs text-(--color-fg-muted)/80 flex items-center gap-1.5">
          {trend === 'up' && <span className="text-emerald-500 font-bold">↗</span>}
          {trend === 'down' && <span className="text-rose-500 font-bold">↘</span>}
          {trend === 'flat' && <span className="text-(--color-fg-muted) font-bold">→</span>}
          {hint}
        </p>
      )}
    </div>
  );
}

export default function OverviewPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const { data: projectData, loading: projectLoading } = useQuery<ProjectQuery>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const { data, loading, refetch } = useQuery<OverviewQuery>(PROJECT_OVERVIEW, {
    variables: { projectId },
    skip: !projectId,
    pollInterval: 30_000,
  });

  const { data: liveEvent } = useSubscription<{ messageUpdated: MessageSummary }>(MESSAGE_UPDATED, {
    variables: { projectId },
    skip: !projectId,
  });

  useEffect(() => {
    if (liveEvent) refetch();
  }, [liveEvent, refetch]);

  if (projectLoading) {
    return (
      <div className="space-y-6 animate-in fade-in duration-500">
        <div className="h-10 w-48 rounded-lg bg-(--color-bg-muted) animate-pulse" />
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
          {Array.from({ length: 6 }).map((_, i) => <SkeletonCard key={i} />)}
        </div>
      </div>
    );
  }

  if (!projectData?.project) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center animate-in fade-in zoom-in-95 duration-500">
        <div className="flex size-16 items-center justify-center rounded-2xl bg-(--color-bg-muted) mb-6 shadow-sm">
          <AlertCircle className="size-8 text-(--color-fg-muted)" />
        </div>
        <h2 className="text-xl font-bold tracking-tight text-(--color-fg)">Project not found</h2>
        <p className="mt-2 text-sm text-(--color-fg-muted) max-w-sm">
          We couldn't find a project named <span className="font-semibold text-(--color-fg)">{project}</span> in tenant <span className="font-semibold text-(--color-fg)">{tenant}</span>.
        </p>
      </div>
    );
  }

  const isMetricsLoading = loading || !data;
  const m = data?.overviewMetrics;

  return (
    <div className="space-y-8 animate-in fade-in duration-500 pb-12">
      <header className="flex flex-col gap-1 md:flex-row md:items-end justify-between">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-(--color-fg)">Overview</h1>
          <p className="text-sm text-(--color-fg-muted) mt-1 flex items-center gap-2">
            <span className="relative flex size-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full size-2 bg-emerald-500"></span>
            </span>
            Live metrics from the last 24 hours
          </p>
        </div>
      </header>

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
        {isMetricsLoading ? (
          Array.from({ length: 6 }).map((_, i) => <SkeletonCard key={i} />)
        ) : m ? (
          <>
            <OverviewMetric label="Sent" value={m.sent24h.toLocaleString()} icon={Send} />
            <OverviewMetric
              label="Delivered"
              value={m.delivered24h.toLocaleString()}
              icon={Activity}
              hint={`${m.deliveryRatePct}% delivery rate`}
              trend={m.deliveryRatePct > 95 ? 'up' : m.deliveryRatePct < 90 ? 'down' : 'flat'}
            />
            <OverviewMetric label="Failed" value={m.failed24h.toLocaleString()} icon={ShieldAlert} trend={m.failed24h > 0 ? 'down' : 'flat'} />
            <OverviewMetric label="Inbound" value={m.inbound24h.toLocaleString()} icon={Inbox} />
            <OverviewMetric label="Spend" value={`$${m.spendUsd24h.toFixed(2)}`} icon={DollarSign} hint="USD, total fees" />
            <OverviewMetric label="Delivery rate" value={`${m.deliveryRatePct}%`} icon={BarChart3} />
          </>
        ) : null}
      </div>

      <div className="w-full">
        <DeliverabilityCard
          tenantId={tenant}
          projectId={projectData.project.id}
          basePath={`/${tenant}/${project}`}
        />
      </div>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) shadow-sm overflow-hidden">
        <header className="flex items-center justify-between p-5 border-b border-(--color-border) bg-(--color-bg-muted)/30">
          <div>
            <h2 className="text-lg font-semibold tracking-tight">Recent messages</h2>
            <p className="text-xs text-(--color-fg-muted) mt-0.5">Real-time outbox stream</p>
          </div>
        </header>
        
        {isMetricsLoading ? (
          <div className="p-8 text-center text-sm text-(--color-fg-muted) animate-pulse">Loading messages...</div>
        ) : data.messages.items.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center px-4">
            <div className="flex size-12 items-center justify-center rounded-full bg-(--color-bg-muted) mb-4">
              <Inbox className="size-5 text-(--color-fg-muted)" />
            </div>
            <h3 className="text-base font-medium text-(--color-fg)">No messages yet</h3>
            <p className="mt-1 text-sm text-(--color-fg-muted) max-w-sm">
              Your outbox is empty. Send your first message using the API:
            </p>
            <code className="mt-4 rounded-md border border-(--color-border) bg-(--color-bg-muted) px-3 py-2 text-xs text-(--color-fg) font-mono shadow-sm">
              com0.messages.send(...)
            </code>
          </div>
        ) : (
          <div className="divide-y divide-(--color-border)">
            {data.messages.items.map((msg) => (
              <div key={msg.id} className="px-5 transition-colors hover:bg-(--color-bg-muted)/50">
                <MessageRow message={msg} />
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

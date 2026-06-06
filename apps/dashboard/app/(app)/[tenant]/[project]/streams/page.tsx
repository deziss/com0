'use client';

import { use, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { Activity, Copy, Radio } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api/client';
import { cn } from '@/lib/utils';
import { StreamTokensPanel } from '@/components/streams/stream-tokens-panel';
import { ReplicationStatusCard } from '@/components/streams/replication-status-card';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

type Topic = 'messages' | 'audit' | 'agent-runs';

interface TopicInfo {
  topic: Topic;
  description: string;
  pulsarTopic: string;
  kafkaTopic: string;
  retentionDays: number;
  estimatedEventsPerDay: number | null;
}
interface Connection {
  pulsar: { serviceUrl: string; tenant: string; namespace: string; topicPrefix: string; authentication: string };
  kafkaBridge: { bootstrapServers: string; securityProtocol: string; saslMechanism: string; topicPrefix: string; usernameNote: string };
  http: { listEvents: string; sse: string };
}
interface StreamEvent {
  id: string;
  type: string;
  topic: Topic;
  createdAt: string;
  data: Record<string, unknown>;
}
interface EventsPage {
  events: StreamEvent[];
  nextCursor: string | null;
  hasMore: boolean;
}

export default function StreamsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const [topic, setTopic] = useState<Topic>('messages');
  const [cursor, setCursor] = useState<string | null>(null);

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const topics = useQuery<TopicInfo[]>({
    queryKey: ['streams.topics', tenant, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<TopicInfo[]>({
        method: 'GET',
        path: `/v1/tenants/${tenant}/projects/${projectId}/streams/topics`,
      }),
  });

  const connection = useQuery<Connection>({
    queryKey: ['streams.connection', tenant, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<Connection>({
        method: 'GET',
        path: `/v1/tenants/${tenant}/projects/${projectId}/streams/connection`,
      }),
  });

  const events = useQuery<EventsPage>({
    queryKey: ['streams.events', tenant, projectId, topic, cursor],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<EventsPage>({
        method: 'GET',
        path: `/v1/tenants/${tenant}/projects/${projectId}/streams/events`,
        query: { topic, ...(cursor ? { cursor } : {}) },
      }),
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Event streams</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Pull-based companion to webhooks. Connect a Pulsar or Kafka client, or just curl this
          endpoint with a cursor — events are replayable for the topic's retention window.
        </p>
      </header>

      <ReplicationStatusCard tenantId={tenant} />

      <StreamTokensPanel tenantId={tenant} />

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Radio className="size-4 text-(--color-brand-600)" />
          <h2 className="text-base font-semibold">Connection</h2>
        </div>
        {connection.isLoading ? (
          <p className="text-sm text-(--color-fg-muted)">Loading…</p>
        ) : connection.isError ? (
          <p className="text-sm text-(--color-danger)">Failed to load connection details. Check API connectivity.</p>
        ) : connection.data ? (
          <dl className="grid gap-3 md:grid-cols-2 text-sm">
            <Field label="Pulsar service URL" value={connection.data.pulsar.serviceUrl} />
            <Field label="Pulsar namespace" value={`${connection.data.pulsar.tenant}/${connection.data.pulsar.namespace}`} />
            <Field label="Kafka bootstrap" value={connection.data.kafkaBridge.bootstrapServers} />
            <Field label="Kafka topic prefix" value={connection.data.kafkaBridge.topicPrefix} />
          </dl>
        ) : (
          <p className="text-sm text-(--color-fg-muted)">No connection info available.</p>
        )}
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        <header className="px-5 py-4 border-b border-(--color-border) flex items-center gap-3">
          <Activity className="size-4 text-(--color-fg-muted)" />
          <h2 className="text-base font-semibold">Live events</h2>
          <div className="ml-auto flex gap-1">
            {(topics.data ?? []).map((t) => (
              <button
                type="button"
                key={t.topic}
                onClick={() => {
                  setTopic(t.topic);
                  setCursor(null);
                }}
                className={cn(
                  'rounded-full px-3 py-1 text-xs font-medium border',
                  topic === t.topic
                    ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                    : 'border-(--color-border) hover:bg-(--color-bg-muted)',
                )}
              >
                {t.topic}
              </button>
            ))}
          </div>
        </header>
        {events.isLoading ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : !events.data?.events.length ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">
            No events on this topic yet. Send a message — the lifecycle events show up here in real time.
          </p>
        ) : (
          <ul className="divide-y divide-(--color-border) max-h-[480px] overflow-y-auto">
            {events.data.events.map((e) => (
              <li key={e.id} className="px-5 py-2 text-sm">
                <div className="flex items-center gap-3">
                  <code className="text-[11px] text-(--color-fg-muted)">
                    {new Date(e.createdAt).toISOString().replace('T', ' ').slice(0, 19)}
                  </code>
                  <span className="rounded bg-(--color-bg-muted) px-1.5 py-0.5 text-[11px] font-mono">
                    {e.type}
                  </span>
                </div>
                <pre className="mt-1 text-[11px] text-(--color-fg-muted) overflow-x-auto">
                  {JSON.stringify(e.data, null, 2)}
                </pre>
              </li>
            ))}
          </ul>
        )}
        <footer className="px-5 py-3 border-t border-(--color-border) flex items-center justify-between">
          <p className="text-xs text-(--color-fg-muted) font-mono">
            cursor: <span className="text-(--color-fg)">{events.data?.nextCursor?.slice(0, 24) ?? '—'}…</span>
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={!events.data?.hasMore}
            onClick={() => events.data?.nextCursor && setCursor(events.data.nextCursor)}
          >
            Older →
          </Button>
        </footer>
      </section>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wider text-(--color-fg-muted)">{label}</dt>
      <dd className="mt-0.5 flex items-center gap-2">
        <code className="text-xs">{value}</code>
        <button
          type="button"
          onClick={() => navigator.clipboard?.writeText(value)}
          className="text-(--color-fg-muted) hover:text-(--color-fg)"
          aria-label="Copy"
        >
          <Copy className="size-3" />
        </button>
      </dd>
    </div>
  );
}

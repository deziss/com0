'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, Copy, RotateCw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn, formatDate } from '@/lib/utils';

interface WebhookRow {
  id: string;
  name: string;
  url: string;
  topics: string[];
  format: 'JSON' | 'CLOUDEVENTS';
  enabled: boolean;
  consecutiveFails: number;
  circuitOpenUntil: string | null;
  lastDeliveryAt: string | null;
  createdAt: string;
}

interface CreatedWebhook extends WebhookRow {
  signingSecret: string;
}

interface DeliveryRow {
  id: string;
  topic: string;
  status: 'PENDING' | 'IN_FLIGHT' | 'SUCCESS' | 'FAILED' | 'DEAD_LETTER';
  attempts: number;
  lastStatusCode: number | null;
  lastResponseMs: number | null;
  nextAttemptAt: string | null;
  succeededAt: string | null;
  createdAt: string;
}

const TOPIC_OPTIONS = [
  'message.queued',
  'message.delivered',
  'message.failed',
  'message.read',
  'message.received',
  'agent.run.completed',
  'webhook.test',
];

export default function WebhooksPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;
  const qc = useQueryClient();

  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [topics, setTopics] = useState<string[]>(['message.delivered', 'message.failed']);
  const [justCreated, setJustCreated] = useState<CreatedWebhook | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const list = useQuery<WebhookRow[]>({
    queryKey: ['webhooks', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<WebhookRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/webhooks`,
      }),
  });

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<CreatedWebhook>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/webhooks`,
        body: { name, url, topics },
      });
    },
    onSuccess: (created) => {
      setJustCreated(created);
      setName('');
      setUrl('');
      qc.invalidateQueries({ queryKey: ['webhooks', tenantId, projectId] });
    },
    onError: (err) => {
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message);
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/webhooks/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['webhooks', tenantId, projectId] }),
  });

  const rotate = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api<CreatedWebhook>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/webhooks/${id}/rotate-secret`,
      });
    },
    onSuccess: (w) => {
      setJustCreated(w);
      qc.invalidateQueries({ queryKey: ['webhooks', tenantId, projectId] });
    },
    onError: (err) => toast.error((err as Error).message),
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Webhooks</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Subscribe your endpoints to platform events. Payloads are signed with HMAC-SHA256 over the
          raw body.
        </p>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
        <div className="grid grid-cols-2 gap-4">
          <div>
            <Label htmlFor="wname">Name</Label>
            <Input id="wname" placeholder="Order events" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="wurl">Endpoint URL</Label>
            <Input
              id="wurl"
              placeholder="https://api.your-app.com/com0/webhook"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </div>
        </div>
        <div>
          <Label htmlFor="wtopics" hint="Send only the topics you care about.">Topics</Label>
          <div id="wtopics" className="flex flex-wrap gap-2">
            {TOPIC_OPTIONS.map((t) => {
              const active = topics.includes(t);
              return (
                <button
                  type="button"
                  key={t}
                  onClick={() => setTopics((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]))}
                  className={
                    'rounded-full px-3 py-1 text-xs font-medium border transition ' +
                    (active
                      ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                      : 'border-(--color-border) hover:bg-(--color-bg-muted)')
                  }
                >
                  {t}
                </button>
              );
            })}
          </div>
        </div>
        <div className="flex justify-end">
          <Button
            onClick={() => create.mutate()}
            disabled={!name.trim() || !url.trim() || topics.length === 0 || create.isPending}
          >
            {create.isPending ? 'Creating…' : 'Create webhook'}
          </Button>
        </div>

        {justCreated ? (
          <div className="rounded-lg border border-(--color-warning) bg-(--color-warning)/5 p-4 space-y-2">
            <p className="text-sm font-medium">Save this signing secret. It won't be shown again.</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 rounded-md bg-(--color-bg) border border-(--color-border) px-3 py-2 text-xs font-mono break-all">
                {justCreated.signingSecret}
              </code>
              <Button
                variant="outline"
                size="icon"
                onClick={() => {
                  void navigator.clipboard.writeText(justCreated.signingSecret);
                  toast.success('Copied');
                }}
                aria-label="Copy secret"
              >
                <Copy className="size-4" />
              </Button>
              <Button variant="ghost" onClick={() => setJustCreated(null)}>
                Done
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        <header className="px-5 py-4 border-b border-(--color-border)">
          <h2 className="text-base font-semibold">Endpoints</h2>
        </header>
        <div className="divide-y divide-(--color-border)">
          {list.isLoading ? (
            <p className="px-5 py-6 text-sm text-(--color-fg-muted)">Loading…</p>
          ) : (list.data ?? []).length === 0 ? (
            <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
              No webhooks yet. Create one above.
            </p>
          ) : (
            list.data!.map((w) => (
              <WebhookCard
                key={w.id}
                w={w}
                tenantId={tenantId}
                projectId={projectId!}
                expanded={expanded === w.id}
                onToggle={() => setExpanded(expanded === w.id ? null : w.id)}
                onRotate={() => rotate.mutate(w.id)}
                onDelete={() => {
                  if (window.confirm(`Delete "${w.name}"? Pending deliveries will be lost.`)) {
                    remove.mutate(w.id);
                  }
                }}
              />
            ))
          )}
        </div>
      </section>
    </div>
  );
}

function WebhookCard({
  w,
  tenantId,
  projectId,
  expanded,
  onToggle,
  onRotate,
  onDelete,
}: {
  w: WebhookRow;
  tenantId: string;
  projectId: string;
  expanded: boolean;
  onToggle: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const deliveries = useQuery<DeliveryRow[]>({
    queryKey: ['webhook-deliveries', w.id],
    enabled: expanded,
    queryFn: () =>
      api<DeliveryRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/webhooks/${w.id}/deliveries`,
      }),
  });

  return (
    <div className="px-5 py-3">
      <div className="grid grid-cols-[auto_1fr_auto_auto] items-center gap-3">
        <button type="button" onClick={onToggle} aria-label="Toggle deliveries">
          {expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </button>
        <div className="min-w-0">
          <p className="font-medium truncate">{w.name}</p>
          <p className="text-xs text-(--color-fg-muted) truncate">{w.url}</p>
          <div className="flex flex-wrap gap-1 mt-1">
            {w.topics.map((t) => (
              <span key={t} className="rounded-full bg-(--color-bg-muted) px-2 py-0.5 text-[11px]">
                {t}
              </span>
            ))}
          </div>
        </div>
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-xs font-medium',
            w.circuitOpenUntil
              ? 'bg-(--color-danger)/15 text-(--color-danger)'
              : w.consecutiveFails > 0
                ? 'bg-(--color-warning)/15'
                : 'bg-(--color-success)/15 text-(--color-success)',
          )}
        >
          {w.circuitOpenUntil ? 'Circuit open' : w.enabled ? 'Healthy' : 'Disabled'}
        </span>
        <div className="flex gap-1">
          <Button variant="ghost" size="icon" onClick={onRotate} aria-label="Rotate secret">
            <RotateCw className="size-4" />
          </Button>
          <Button variant="ghost" size="icon" onClick={onDelete} aria-label="Delete">
            <Trash2 className="size-4 text-(--color-danger)" />
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="mt-3 rounded-lg border border-(--color-border) bg-(--color-bg)">
          <header className="px-3 py-2 border-b border-(--color-border) text-xs font-medium uppercase tracking-wider text-(--color-fg-muted)">
            Recent deliveries
          </header>
          {deliveries.isLoading ? (
            <p className="px-3 py-3 text-sm text-(--color-fg-muted)">Loading…</p>
          ) : (deliveries.data ?? []).length === 0 ? (
            <p className="px-3 py-3 text-sm text-(--color-fg-muted)">No deliveries yet.</p>
          ) : (
            <div className="divide-y divide-(--color-border)">
              {deliveries.data!.map((d) => (
                <div
                  key={d.id}
                  className="grid grid-cols-[1fr_auto_auto_auto] items-center gap-3 px-3 py-2 text-sm"
                >
                  <span className="font-mono text-xs truncate">{d.topic}</span>
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[11px] font-medium',
                      d.status === 'SUCCESS'
                        ? 'bg-(--color-success)/15 text-(--color-success)'
                        : d.status === 'PENDING' || d.status === 'IN_FLIGHT'
                          ? 'bg-(--color-bg-muted)'
                          : 'bg-(--color-danger)/15 text-(--color-danger)',
                    )}
                  >
                    {d.status}
                  </span>
                  <span className="text-xs text-(--color-fg-muted) tabular-nums">
                    {d.attempts}× · {d.lastStatusCode ?? '—'}
                  </span>
                  <span className="text-xs text-(--color-fg-muted) tabular-nums">
                    {formatDate(d.createdAt)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

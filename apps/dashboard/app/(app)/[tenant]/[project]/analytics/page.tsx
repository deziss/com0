'use client';

import { use, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api } from '@/lib/api/client';
import { formatDate } from '@/lib/utils';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

interface VolumeRow {
  bucket: string;
  channel: string;
  status: string;
  count: number;
}

interface DeliverabilityRow {
  channel: string;
  sent: number;
  delivered: number;
  failed: number;
  deliveryRatePct: number;
  failureRatePct: number;
}

interface SpendRow {
  bucket: string;
  metric: string;
  chargedUsd: number;
}

const WINDOWS = ['1h', '24h', '7d', '30d'] as const;
type Window = (typeof WINDOWS)[number];

const CHANNEL_COLORS: Record<string, string> = {
  EMAIL: 'oklch(62% 0.18 250)',
  SMS: 'oklch(70% 0.20 145)',
  WHATSAPP: 'oklch(70% 0.20 165)',
  PUSH: 'oklch(70% 0.18 290)',
  VOICE: 'oklch(72% 0.16 80)',
};

export default function AnalyticsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;
  const [timeWindow, setTimeWindow] = useState<Window>('24h');

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;

  const volume = useQuery<VolumeRow[]>({
    queryKey: ['analytics-volume', tenantId, projectId, timeWindow],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<VolumeRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/analytics/volume`,
        query: { window: timeWindow },
      }),
  });

  const deliv = useQuery<DeliverabilityRow[]>({
    queryKey: ['analytics-deliv', tenantId, projectId, timeWindow],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<DeliverabilityRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/analytics/deliverability`,
        query: { window: timeWindow },
      }),
  });

  const spendWindow = timeWindow === '1h' ? '24h' : timeWindow;
  const spend = useQuery<SpendRow[]>({
    queryKey: ['analytics-spend', tenantId, projectId, spendWindow],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<SpendRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/analytics/spend`,
        query: { window: spendWindow },
      }),
  });

  // Pivot volume: one row per bucket, channels as columns. Sum statuses
  // (we filter to outbound + delivered for the trend; full breakdown
  // lives in the deliverability table below).
  const volumeChart = pivotVolume(volume.data ?? []);
  const spendChart = pivotSpend(spend.data ?? []);

  return (
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Analytics</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Volume, deliverability, and spend across channels.
          </p>
        </div>
        <div className="flex gap-1">
          {WINDOWS.map((w) => (
            <button
              type="button"
              key={w}
              onClick={() => setTimeWindow(w)}
              className={cn(
                'rounded-full px-3 py-1 text-xs font-medium border',
                timeWindow === w
                  ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                  : 'border-(--color-border) hover:bg-(--color-bg-muted)',
              )}
            >
              {w}
            </button>
          ))}
        </div>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <h2 className="text-base font-semibold mb-4">Volume by channel</h2>
        {volume.isFetching && volumeChart.rows.length === 0 ? (
          <div className="h-72 animate-pulse rounded-lg bg-(--color-bg-muted)" />
        ) : volumeChart.rows.length === 0 ? (
          <p className="text-sm text-(--color-fg-muted) py-12 text-center">No outbound traffic in this window.</p>
        ) : (
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={volumeChart.rows}>
                <CartesianGrid strokeDasharray="3 3" stroke="oklch(var(--color-border))" />
                <XAxis
                  dataKey="bucket"
                  tick={{ fontSize: 11 }}
                  tickFormatter={(v: string) => formatBucket(v, timeWindow)}
                />
                <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                <Tooltip
                  contentStyle={{
                    background: 'var(--color-bg-elevated)',
                    border: '1px solid var(--color-border)',
                    fontSize: 12,
                  }}
                  labelFormatter={(v: string) => formatDate(v)}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                {volumeChart.channels.map((ch) => (
                  <Bar
                    key={ch}
                    dataKey={ch}
                    stackId="a"
                    fill={CHANNEL_COLORS[ch] ?? 'oklch(60% 0.05 250)'}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <h2 className="text-base font-semibold mb-4">Deliverability</h2>
        {deliv.isFetching && !deliv.data ? (
          <div className="h-24 animate-pulse rounded-lg bg-(--color-bg-muted)" />
        ) : deliv.isError ? (
          <p className="text-sm text-(--color-danger) py-12 text-center">Failed to load deliverability data.</p>
        ) : (deliv.data ?? []).length === 0 ? (
          <p className="text-sm text-(--color-fg-muted) py-12 text-center">No traffic in this window.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted)">
              <tr>
                <th className="px-2 py-2 text-left">Channel</th>
                <th className="px-2 py-2 text-right">Sent</th>
                <th className="px-2 py-2 text-right">Delivered</th>
                <th className="px-2 py-2 text-right">Failed</th>
                <th className="px-2 py-2 text-right">Delivery rate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-(--color-border)">
              {deliv.data!.map((r) => (
                <tr key={r.channel}>
                  <td className="px-2 py-2 font-medium">{r.channel}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{r.sent.toLocaleString()}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{r.delivered.toLocaleString()}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{r.failed.toLocaleString()}</td>
                  <td className="px-2 py-2 text-right">
                    <DeliveryBadge pct={r.deliveryRatePct} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <h2 className="text-base font-semibold mb-4">Spend</h2>
        {spend.isFetching && spendChart.rows.length === 0 ? (
          <div className="h-72 animate-pulse rounded-lg bg-(--color-bg-muted)" />
        ) : spendChart.rows.length === 0 ? (
          <p className="text-sm text-(--color-fg-muted) py-12 text-center">No spend in this window.</p>
        ) : (
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={spendChart.rows}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis
                  dataKey="bucket"
                  tick={{ fontSize: 11 }}
                  tickFormatter={(v: string) => formatBucket(v, spendWindow)}
                />
                <YAxis
                  tick={{ fontSize: 11 }}
                  tickFormatter={(v: number) => `$${v.toFixed(2)}`}
                />
                <Tooltip
                  contentStyle={{
                    background: 'var(--color-bg-elevated)',
                    border: '1px solid var(--color-border)',
                    fontSize: 12,
                  }}
                  formatter={(v: number) => `$${v.toFixed(4)}`}
                  labelFormatter={(v: string) => formatDate(v)}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                {spendChart.metrics.map((m, i) => (
                  <Line
                    key={m}
                    type="monotone"
                    dataKey={m}
                    stroke={`oklch(${60 + i * 4}% 0.18 ${(i * 47) % 360})`}
                    strokeWidth={2}
                    dot={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </section>
    </div>
  );
}

function pivotVolume(rows: VolumeRow[]): { rows: Record<string, unknown>[]; channels: string[] } {
  // Sum across statuses; one column per channel.
  const byBucket = new Map<string, Record<string, number | string>>();
  const channels = new Set<string>();
  for (const r of rows) {
    const ex = byBucket.get(r.bucket) ?? { bucket: r.bucket };
    ex[r.channel] = (Number(ex[r.channel] ?? 0) as number) + r.count;
    byBucket.set(r.bucket, ex);
    channels.add(r.channel);
  }
  const out = Array.from(byBucket.values()).sort(
    (a, b) => new Date(a.bucket as string).getTime() - new Date(b.bucket as string).getTime(),
  );
  return { rows: out, channels: Array.from(channels).sort() };
}

function pivotSpend(rows: SpendRow[]): { rows: Record<string, unknown>[]; metrics: string[] } {
  const byBucket = new Map<string, Record<string, number | string>>();
  const metrics = new Set<string>();
  for (const r of rows) {
    const ex = byBucket.get(r.bucket) ?? { bucket: r.bucket };
    ex[r.metric] = (Number(ex[r.metric] ?? 0) as number) + r.chargedUsd;
    byBucket.set(r.bucket, ex);
    metrics.add(r.metric);
  }
  const out = Array.from(byBucket.values()).sort(
    (a, b) => new Date(a.bucket as string).getTime() - new Date(b.bucket as string).getTime(),
  );
  return { rows: out, metrics: Array.from(metrics).sort() };
}

function formatBucket(v: string, window: Window): string {
  const d = new Date(v);
  if (window === '1h' || window === '24h') {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function DeliveryBadge({ pct }: { pct: number }) {
  const cls = pct >= 95
    ? 'bg-(--color-success)/15 text-(--color-success)'
    : pct >= 90
      ? 'bg-(--color-warning)/15'
      : 'bg-(--color-danger)/15 text-(--color-danger)';
  return (
    <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', cls)}>
      {pct.toFixed(2)}%
    </span>
  );
}

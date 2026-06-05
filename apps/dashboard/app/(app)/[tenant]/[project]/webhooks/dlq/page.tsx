'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api, Com0Error } from '@/lib/api/client';
import { cn } from '@/lib/utils';

type Status = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'DEAD' | 'DEAD_LETTER';

interface Delivery {
  id: string;
  webhookId: string;
  webhookName: string;
  webhookUrl: string;
  topic: string;
  status: Status;
  attempts: number;
  lastStatusCode: number | null;
  lastResponseMs: number | null;
  lastResponseBody: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
}

interface ListResp {
  deliveries: Delivery[];
  nextCursor: string | null;
  hasMore: boolean;
}

interface SummaryRow {
  webhookId: string;
  webhookName: string;
  pending: number;
  failed: number;
  dead: number;
}

const STATUS_FILTERS: ('ALL' | Status)[] = ['ALL', 'DEAD', 'FAILED', 'PENDING', 'SUCCEEDED'];

export default function DlqPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();
  const [filter, setFilter] = useState<'ALL' | Status>('DEAD');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<string | null>(null);

  const summary = useQuery<SummaryRow[]>({
    queryKey: ['dlq-summary', tenantId],
    queryFn: () =>
      api<SummaryRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/webhook-deliveries/summary/by-webhook`,
      }),
  });

  const list = useQuery<ListResp>({
    queryKey: ['dlq-list', tenantId, filter],
    queryFn: () =>
      api<ListResp>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/webhook-deliveries`,
        query: { ...(filter !== 'ALL' ? { status: filter === 'DEAD' ? 'DEAD_LETTER' : filter } : {}), limit: 50 },
      }),
  });

  const replay = useMutation({
    mutationFn: (ids: string[]) =>
      api<{ requeued: number }>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/webhook-deliveries/replay`,
        body: { ids },
      }),
    onSuccess: (out) => {
      toast.success(`Requeued ${out.requeued.toLocaleString()} deliveries`);
      setSelected(new Set());
      qc.invalidateQueries({ queryKey: ['dlq-list', tenantId] });
      qc.invalidateQueries({ queryKey: ['dlq-summary', tenantId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const replayAllDead = useMutation({
    mutationFn: () =>
      api<{ requeued: number }>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/webhook-deliveries/replay-topic`,
        body: {},
      }),
    onSuccess: (out) => {
      toast.success(`Requeued every DEAD delivery: ${out.requeued.toLocaleString()}`);
      qc.invalidateQueries({ queryKey: ['dlq-list', tenantId] });
      qc.invalidateQueries({ queryKey: ['dlq-summary', tenantId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const items = list.data?.deliveries ?? [];
  const totalDead = (summary.data ?? []).reduce((acc, r) => acc + r.dead, 0);

  return (
    <div className="space-y-6">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Webhook DLQ</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Failed deliveries land here after retries are exhausted. Replay individually after
            you fix your endpoint, or batch-replay everything DEAD once your fix is shipped.
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            onClick={() => {
              qc.invalidateQueries({ queryKey: ['dlq-list', tenantId] });
              qc.invalidateQueries({ queryKey: ['dlq-summary', tenantId] });
            }}
          >
            <RefreshCw className="size-4" />
            Refresh
          </Button>
          <Button
            disabled={totalDead === 0 || replayAllDead.isPending}
            onClick={() => {
              if (
                window.confirm(
                  `Replay every DEAD delivery (${totalDead.toLocaleString()})? They go back to PENDING with attempts=0.`,
                )
              ) {
                replayAllDead.mutate();
              }
            }}
          >
            <RotateCcw className="size-4" />
            Replay all DEAD
          </Button>
        </div>
      </header>

      {summary.data && summary.data.length > 0 ? (
        <section className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {summary.data.map((s) => (
            <div
              key={s.webhookId}
              className="rounded-lg border border-(--color-border) bg-(--color-bg-elevated) p-4"
            >
              <p className="text-sm font-medium truncate">{s.webhookName}</p>
              <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
                <Stat label="Pending" value={s.pending} tone="default" />
                <Stat label="Failed" value={s.failed} tone="warn" />
                <Stat label="Dead" value={s.dead} tone="danger" />
              </div>
            </div>
          ))}
        </section>
      ) : null}

      <div className="flex items-center gap-2 flex-wrap">
        {STATUS_FILTERS.map((s) => (
          <button
            type="button"
            key={s}
            onClick={() => {
              setFilter(s);
              setSelected(new Set());
            }}
            className={cn(
              'rounded-full px-3 py-1 text-xs font-medium border',
              filter === s
                ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                : 'border-(--color-border) hover:bg-(--color-bg-muted)',
            )}
          >
            {s}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-(--color-fg-muted)">
            {selected.size} selected
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={selected.size === 0 || replay.isPending}
            onClick={() => replay.mutate(Array.from(selected))}
          >
            {replay.isPending ? 'Replaying…' : 'Replay selected'}
          </Button>
        </div>
      </div>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        {list.isLoading ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : items.length === 0 ? (
          <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
            No deliveries match this filter.
          </p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted)">
              <tr>
                <th className="px-3 py-2">
                  <input
                    type="checkbox"
                    checked={items.length > 0 && items.every((d) => selected.has(d.id))}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelected(new Set(items.map((d) => d.id)));
                      } else {
                        setSelected(new Set());
                      }
                    }}
                    aria-label="Select all"
                  />
                </th>
                <th className="px-3 py-2 text-left">Topic</th>
                <th className="px-3 py-2 text-left">Webhook</th>
                <th className="px-3 py-2 text-left">Status</th>
                <th className="px-3 py-2 text-right">Attempts</th>
                <th className="px-3 py-2 text-right">Last code</th>
                <th className="px-3 py-2 text-right">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-(--color-border)">
              {items.map((d) => (
                <Row
                  key={d.id}
                  d={d}
                  selected={selected.has(d.id)}
                  expanded={expanded === d.id}
                  onSelect={(checked) => {
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (checked) next.add(d.id);
                      else next.delete(d.id);
                      return next;
                    });
                  }}
                  onExpand={() => setExpanded(expanded === d.id ? null : d.id)}
                  onReplay={() => replay.mutate([d.id])}
                />
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function Row({
  d,
  selected,
  expanded,
  onSelect,
  onExpand,
  onReplay,
}: {
  d: Delivery;
  selected: boolean;
  expanded: boolean;
  onSelect: (checked: boolean) => void;
  onExpand: () => void;
  onReplay: () => void;
}) {
  return (
    <>
      <tr className={cn(expanded ? 'bg-(--color-bg-muted)/40' : '')}>
        <td className="px-3 py-2">
          <input
            type="checkbox"
            checked={selected}
            onChange={(e) => onSelect(e.target.checked)}
            aria-label="Select"
          />
        </td>
        <td className="px-3 py-2 font-mono text-xs">{d.topic}</td>
        <td className="px-3 py-2">
          <p className="font-medium">{d.webhookName}</p>
          <p className="text-[11px] text-(--color-fg-muted) truncate max-w-xs">{d.webhookUrl}</p>
        </td>
        <td className="px-3 py-2">
          <StatusPill status={d.status} />
        </td>
        <td className="px-3 py-2 text-right tabular-nums">{d.attempts}</td>
        <td className="px-3 py-2 text-right tabular-nums">
          {d.lastStatusCode ?? '—'}
          {d.lastResponseMs ? (
            <span className="text-[10px] text-(--color-fg-muted) ml-1">
              {d.lastResponseMs}ms
            </span>
          ) : null}
        </td>
        <td className="px-3 py-2 text-right text-xs text-(--color-fg-muted) tabular-nums">
          <button type="button" onClick={onExpand} className="hover:underline">
            {new Date(d.createdAt).toISOString().slice(0, 19).replace('T', ' ')}
          </button>
        </td>
      </tr>
      {expanded ? (
        <tr className="bg-(--color-bg-muted)/40">
          <td />
          <td colSpan={6} className="px-3 py-3">
            <div className="flex items-start gap-3">
              <AlertTriangle className="size-4 text-(--color-warning) mt-0.5" />
              <div className="flex-1 min-w-0">
                <p className="text-xs font-medium">Last response body</p>
                <pre className="mt-1 text-[11px] text-(--color-fg-muted) bg-(--color-bg) rounded p-2 overflow-x-auto max-h-40">
                  {d.lastResponseBody ?? '(no response captured)'}
                </pre>
              </div>
              <Button size="sm" variant="outline" onClick={onReplay}>
                <RotateCcw className="size-3" /> Replay
              </Button>
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone: 'default' | 'warn' | 'danger' }) {
  return (
    <div
      className={cn(
        'rounded-md px-2 py-1.5',
        tone === 'danger' && value > 0 ? 'bg-(--color-danger)/10' : '',
        tone === 'warn' && value > 0 ? 'bg-(--color-warning)/10' : '',
        tone === 'default' ? 'bg-(--color-bg-muted)' : '',
      )}
    >
      <p className="text-[10px] uppercase tracking-wider text-(--color-fg-muted)">{label}</p>
      <p className="font-semibold tabular-nums">{value.toLocaleString()}</p>
    </div>
  );
}

function StatusPill({ status }: { status: Status }) {
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-[11px] font-medium',
        status === 'SUCCEEDED'
          ? 'bg-(--color-success)/15 text-(--color-success)'
          : (status === 'DEAD' || status === 'DEAD_LETTER')
            ? 'bg-(--color-danger)/15 text-(--color-danger)'
            : status === 'FAILED'
              ? 'bg-(--color-warning)/15'
              : 'bg-(--color-bg-muted)',
      )}
    >
      {status === 'DEAD_LETTER' ? 'DEAD' : status}
    </span>
  );
}

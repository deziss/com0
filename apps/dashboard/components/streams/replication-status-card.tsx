// Replication status card.
//
// Surfaces the Pulsar geo-replication state for the tenant: which
// region is home, which regions hold replicas, and the per-cluster
// backlog (how far behind the replicas are in bytes). Healthy = backlog
// < 1 MiB; warning < 100 MiB; critical otherwise.

'use client';

import { Globe2, Loader2, ShieldCheck } from 'lucide-react';
import { useStreamReplication } from '@/lib/hooks/use-pulsar-streams';
import { cn } from '@/lib/utils';

interface Props {
  tenantId: string;
}

export function ReplicationStatusCard({ tenantId }: Props) {
  const { data, isLoading, isError, error } = useStreamReplication({ tenantId });

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-card p-3 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden /> loading replication state…
      </div>
    );
  }
  if (isError || !data) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
        Replication state unavailable: {(error as Error | undefined)?.message ?? 'unknown error'}
      </div>
    );
  }

  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <header className="mb-3 flex items-center gap-2">
        <Globe2 className="size-4 text-muted-foreground" aria-hidden />
        <h3 className="text-sm font-semibold">Geo-replication</h3>
        <span className="ml-auto text-xs text-muted-foreground">
          tenant {data.tenant} · namespace {data.namespace}
        </span>
      </header>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {data.clusters.map((cluster) => {
          const backlog = data.replicationBacklogBytes[cluster] ?? 0;
          const verdict = backlogVerdict(backlog);
          const home = cluster === data.homeCluster;
          return (
            <div
              key={cluster}
              className={cn(
                'flex items-start justify-between gap-3 rounded-md border p-3 text-sm',
                verdict === 'CRITICAL' && 'border-destructive/40 bg-destructive/5',
                verdict === 'WARN' && 'border-amber-500/40 bg-amber-500/5',
                verdict === 'OK' && 'border-emerald-500/40 bg-emerald-500/5',
              )}
            >
              <div>
                <div className="font-mono text-xs">{cluster}</div>
                {home ? (
                  <div className="mt-1 inline-flex items-center gap-1 rounded bg-foreground/5 px-1.5 py-0.5 text-[10px] uppercase">
                    <ShieldCheck className="size-3" aria-hidden /> home
                  </div>
                ) : null}
              </div>
              <div className="text-right">
                <div className="text-xs text-muted-foreground">backlog</div>
                <div className="font-mono text-sm">{formatBytes(backlog)}</div>
                <div className="text-[10px] uppercase tracking-wide">{verdict}</div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function backlogVerdict(bytes: number): 'OK' | 'WARN' | 'CRITICAL' {
  if (bytes < 1 << 20) return 'OK';
  if (bytes < 100 * (1 << 20)) return 'WARN';
  return 'CRITICAL';
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KiB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

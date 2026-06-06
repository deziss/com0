'use client';

import { use, useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Search, ShieldCheck, ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api/client';
import { cn } from '@/lib/utils';

interface AuditEvent {
  id: string;
  occurredAt: string;
  actorKind: 'USER' | 'API_KEY' | 'SYSTEM' | 'AGENT' | 'SUPPORT_IMPERSONATION';
  actorEmail: string | null;
  actorIp: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  outcome: 'SUCCESS' | 'FAILURE' | 'DENIED';
  reason: string | null;
  diffJson: Record<string, unknown> | null;
  rowHash: string;
  prevHash: string | null;
}

interface VerifyResult {
  ok: boolean;
  brokenAt?: string;
}

export default function AuditPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant } = use(params);
  const tenantId = tenant;
  const [action, setAction] = useState('');
  const [resourceType, setResourceType] = useState('');
  const [search, setSearch] = useState('');

  const list = useQuery<AuditEvent[]>({
    queryKey: ['audit', tenantId, action, resourceType],
    queryFn: () =>
      api<AuditEvent[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/audit`,
        query: {
          action: action || undefined,
          resourceType: resourceType || undefined,
          limit: 200,
        },
      }),
  });

  const verify = useMutation({
    mutationFn: () =>
      api<VerifyResult>({ method: 'GET', path: `/v1/tenants/${tenantId}/audit/verify` }),
    onSuccess: (result) => {
      if (!result.ok) {
        toast.warning(`Chain broken at event ${result.brokenAt?.slice(0, 8) ?? 'unknown'}`);
      }
    },
    onError: (err) => toast.error((err as Error).message),
  });

  const filtered = (list.data ?? []).filter((e) =>
    search
      ? `${e.action} ${e.resourceType} ${e.actorEmail ?? ''} ${e.resourceId ?? ''}`
          .toLowerCase()
          .includes(search.toLowerCase())
      : true,
  );

  return (
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Audit log</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Hash-chained, append-only. Every row's <code>rowHash</code> covers the previous —
            tampering breaks the chain and surfaces during integrity checks.
          </p>
        </div>
        <Button variant="outline" onClick={() => verify.mutate()} disabled={verify.isPending}>
          {verify.isPending ? (
            'Verifying…'
          ) : verify.data?.ok ? (
            <><ShieldCheck className="size-4 text-(--color-success)" /> Chain valid</>
          ) : verify.data ? (
            <><ShieldAlert className="size-4 text-(--color-danger)" /> Broken at {verify.data.brokenAt?.slice(0, 8)}</>
          ) : (
            <><ShieldCheck className="size-4" /> Verify chain</>
          )}
        </Button>
      </header>

      <div className="flex flex-wrap gap-2 items-end">
        <div>
          <label className="block text-xs font-medium text-(--color-fg-muted) mb-1">Action</label>
          <Input
            className="w-48"
            value={action}
            onChange={(e) => setAction(e.target.value)}
            placeholder="api_key.create"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-(--color-fg-muted) mb-1">Resource type</label>
          <Input
            className="w-48"
            value={resourceType}
            onChange={(e) => setResourceType(e.target.value)}
            placeholder="ApiKey"
          />
        </div>
        <div className="relative ml-auto">
          <Search className="size-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-(--color-fg-muted)" />
          <Input
            className="pl-8 max-w-sm"
            placeholder="Search rows…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-(--color-bg-muted) text-xs uppercase tracking-wider text-(--color-fg-muted)">
            <tr>
              <th className="px-4 py-2 text-left">When</th>
              <th className="px-4 py-2 text-left">Actor</th>
              <th className="px-4 py-2 text-left">Action</th>
              <th className="px-4 py-2 text-left">Resource</th>
              <th className="px-4 py-2 text-right">Outcome</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-(--color-border)">
            {list.isLoading ? (
              <tr><td colSpan={5} className="px-4 py-6 text-(--color-fg-muted)">Loading…</td></tr>
            ) : filtered.length === 0 ? (
              <tr><td colSpan={5} className="px-4 py-6 text-(--color-fg-muted)">No events match.</td></tr>
            ) : (
              filtered.map((e) => (
                <tr key={e.id} className="hover:bg-(--color-bg-muted)/40">
                  <td className="px-4 py-2 text-xs text-(--color-fg-muted) tabular-nums whitespace-nowrap">
                    {new Date(e.occurredAt).toLocaleString()}
                  </td>
                  <td className="px-4 py-2 text-xs">
                    <p className="font-mono">{e.actorKind}</p>
                    {e.actorEmail ? <p className="text-(--color-fg-muted)">{e.actorEmail}</p> : null}
                    {e.actorIp ? <p className="text-(--color-fg-muted) font-mono">{e.actorIp}</p> : null}
                  </td>
                  <td className="px-4 py-2 font-mono text-xs">{e.action}</td>
                  <td className="px-4 py-2 text-xs">
                    <p>{e.resourceType}</p>
                    {e.resourceId ? (
                      <p className="font-mono text-(--color-fg-muted) truncate max-w-[200px]" title={e.resourceId}>
                        {e.resourceId}
                      </p>
                    ) : null}
                  </td>
                  <td className="px-4 py-2 text-right">
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-[11px] font-medium',
                        e.outcome === 'SUCCESS'
                          ? 'bg-(--color-success)/15 text-(--color-success)'
                          : 'bg-(--color-danger)/15 text-(--color-danger)',
                      )}
                    >
                      {e.outcome}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}

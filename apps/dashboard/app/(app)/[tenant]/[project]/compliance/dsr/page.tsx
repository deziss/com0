'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Download, FileSearch, ShieldOff, Trash2, UserPen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { cn } from '@/lib/utils';

type Kind = 'EXPORT' | 'DELETE' | 'RECTIFY' | 'RESTRICT' | 'OBJECT';
type SubjectKind = 'EMAIL' | 'PHONE' | 'EXTERNAL_ID';

interface DsrRow {
  id: string;
  kind: Kind;
  subjectId: string;
  subjectKind: SubjectKind;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'REJECTED';
  bundleUrl: string | null;
  summaryJson: Record<string, number> | null;
  createdAt: string;
  completedAt: string | null;
  rejectionReason: string | null;
}

const KINDS: { kind: Kind; label: string; icon: typeof Download; description: string }[] = [
  {
    kind: 'EXPORT',
    label: 'Export (Article 15)',
    icon: Download,
    description: 'Assemble every record we hold about the subject into a downloadable JSON bundle.',
  },
  {
    kind: 'DELETE',
    label: 'Erase (Article 17)',
    icon: Trash2,
    description: 'Purge the subject from all PII tables; redact in-flight messages.',
  },
  {
    kind: 'RECTIFY',
    label: 'Rectify (Article 16)',
    icon: UserPen,
    description: 'Apply a partial update to the subject\'s contact record.',
  },
  {
    kind: 'RESTRICT',
    label: 'Restrict (Article 18)',
    icon: ShieldOff,
    description: 'Mark all consent off + add tenant-wide suppression entries; keep the records.',
  },
  {
    kind: 'OBJECT',
    label: 'Object (Article 21)',
    icon: ShieldOff,
    description: 'Same as Restrict, but the rejection reason filed with regulators is OBJECT.',
  },
];

export default function DsrPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();
  const [kind, setKind] = useState<Kind>('EXPORT');
  const [subjectKind, setSubjectKind] = useState<SubjectKind>('EMAIL');
  const [subjectId, setSubjectId] = useState('');
  const [rectify, setRectify] = useState({ firstName: '', lastName: '', email: '', phoneE164: '' });

  const list = useQuery<DsrRow[]>({
    queryKey: ['dsr', tenantId],
    queryFn: () => api<DsrRow[]>({ method: 'GET', path: `/v1/tenants/${tenantId}/dsr` }),
  });

  const create = useMutation({
    mutationFn: () =>
      api<DsrRow>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/dsr`,
        body: {
          kind,
          subjectKind,
          subjectId,
          ...(kind === 'RECTIFY'
            ? {
                rectifyPatch: Object.fromEntries(
                  Object.entries(rectify).filter(([, v]) => v.trim().length > 0),
                ),
              }
            : {}),
        },
      }),
    onSuccess: (row) => {
      toast.success(`DSR ${row.kind} completed (${Object.values(row.summaryJson ?? {}).reduce((a, b) => a + b, 0)} rows touched)`);
      setSubjectId('');
      qc.invalidateQueries({ queryKey: ['dsr', tenantId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Data subject rights</h1>
        <p className="text-sm text-(--color-fg-muted)">
          File access, erasure, rectification, restriction, and objection requests under
          GDPR Articles 15–21. Each request is audit-logged with the operator who filed it.
        </p>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
        <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
          {KINDS.map((k) => {
            const Icon = k.icon;
            const active = kind === k.kind;
            return (
              <button
                type="button"
                key={k.kind}
                onClick={() => setKind(k.kind)}
                className={cn(
                  'rounded-lg border p-3 text-left transition',
                  active
                    ? 'border-(--color-brand-600) bg-(--color-brand-600)/5'
                    : 'border-(--color-border) hover:bg-(--color-bg-muted)',
                )}
              >
                <Icon className="size-4 mb-1.5 text-(--color-brand-600)" />
                <p className="text-sm font-medium">{k.label}</p>
                <p className="text-xs text-(--color-fg-muted) mt-0.5">{k.description}</p>
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-[180px_1fr] gap-3 items-end">
          <div>
            <Label htmlFor="subkind">Subject kind</Label>
            <select
              id="subkind"
              value={subjectKind}
              onChange={(e) => setSubjectKind(e.target.value as SubjectKind)}
              className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
            >
              <option value="EMAIL">Email</option>
              <option value="PHONE">Phone (E.164)</option>
              <option value="EXTERNAL_ID">External ID</option>
            </select>
          </div>
          <div>
            <Label htmlFor="subid">Subject identifier</Label>
            <Input
              id="subid"
              value={subjectId}
              onChange={(e) => setSubjectId(e.target.value)}
              placeholder={
                subjectKind === 'EMAIL'
                  ? 'alex@example.com'
                  : subjectKind === 'PHONE'
                    ? '+15555550123'
                    : 'usr_abc123'
              }
            />
          </div>
        </div>

        {kind === 'RECTIFY' ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <Label>First name</Label>
              <Input value={rectify.firstName} onChange={(e) => setRectify({ ...rectify, firstName: e.target.value })} />
            </div>
            <div>
              <Label>Last name</Label>
              <Input value={rectify.lastName} onChange={(e) => setRectify({ ...rectify, lastName: e.target.value })} />
            </div>
            <div>
              <Label>Email</Label>
              <Input value={rectify.email} onChange={(e) => setRectify({ ...rectify, email: e.target.value })} />
            </div>
            <div>
              <Label>Phone (E.164)</Label>
              <Input value={rectify.phoneE164} onChange={(e) => setRectify({ ...rectify, phoneE164: e.target.value })} />
            </div>
          </div>
        ) : null}

        <div className="flex justify-end">
          <Button onClick={() => create.mutate()} disabled={!subjectId.trim() || create.isPending}>
            {create.isPending ? 'Running…' : `File ${kind}`}
          </Button>
        </div>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        <header className="px-5 py-4 border-b border-(--color-border) flex items-center gap-2">
          <FileSearch className="size-4 text-(--color-fg-muted)" />
          <h2 className="text-base font-semibold">History</h2>
          <span className="text-xs text-(--color-fg-muted) ml-auto">
            Audit window: 7 years
          </span>
        </header>
        <table className="w-full text-sm">
          <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted)">
            <tr>
              <th className="px-5 py-2 text-left">Kind</th>
              <th className="px-5 py-2 text-left">Subject</th>
              <th className="px-5 py-2 text-left">Status</th>
              <th className="px-5 py-2 text-right">Filed</th>
              <th className="px-5 py-2 text-right">Counts</th>
              <th className="px-5 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-(--color-border)">
            {list.isLoading ? (
              <tr><td colSpan={6} className="px-5 py-4 text-(--color-fg-muted)">Loading…</td></tr>
            ) : !list.data?.length ? (
              <tr><td colSpan={6} className="px-5 py-4 text-(--color-fg-muted)">No DSR requests yet.</td></tr>
            ) : (
              list.data.map((r) => (
                <tr key={r.id}>
                  <td className="px-5 py-2 font-medium">{r.kind}</td>
                  <td className="px-5 py-2 font-mono text-xs">
                    {r.subjectKind}: {r.subjectId}
                  </td>
                  <td className="px-5 py-2">
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-[11px] font-medium',
                        r.status === 'COMPLETED'
                          ? 'bg-(--color-success)/15 text-(--color-success)'
                          : r.status === 'REJECTED'
                            ? 'bg-(--color-danger)/15 text-(--color-danger)'
                            : 'bg-(--color-warning)/15',
                      )}
                    >
                      {r.status}
                    </span>
                    {r.rejectionReason ? (
                      <p className="text-xs text-(--color-fg-muted) mt-0.5">{r.rejectionReason}</p>
                    ) : null}
                  </td>
                  <td className="px-5 py-2 text-right text-xs text-(--color-fg-muted) tabular-nums">
                    {new Date(r.createdAt).toLocaleString()}
                  </td>
                  <td className="px-5 py-2 text-right text-xs tabular-nums">
                    {r.summaryJson
                      ? Object.entries(r.summaryJson).map(([k, v]) => (
                          <div key={k} className="text-(--color-fg-muted)">
                            {k}: <span className="text-(--color-fg)">{v.toLocaleString()}</span>
                          </div>
                        ))
                      : '—'}
                  </td>
                  <td className="px-5 py-2 text-right">
                    {r.bundleUrl ? (
                      <Button asChild variant="outline" size="sm">
                        <a href={r.bundleUrl} target="_blank" rel="noreferrer">
                          <Download className="size-3" /> Bundle
                        </a>
                      </Button>
                    ) : null}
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

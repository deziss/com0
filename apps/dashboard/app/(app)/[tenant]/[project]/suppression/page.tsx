'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Download, Plus, Search, Trash2, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

interface SuppressionRow {
  id: string;
  channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE';
  identifier: string;
  reason: 'MANUAL' | 'OPT_OUT' | 'BOUNCE' | 'COMPLAINT' | 'INVALID' | 'COMPLIANCE';
  metadataJson: { note?: string } | null;
  createdAt: string;
  expiresAt: string | null;
}

const CHANNEL_FILTERS = ['ALL', 'EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'] as const;
const REASONS = ['MANUAL', 'OPT_OUT', 'BOUNCE', 'COMPLAINT', 'INVALID', 'COMPLIANCE'] as const;

export default function SuppressionPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;
  const [channel, setChannel] = useState<(typeof CHANNEL_FILTERS)[number]>('ALL');
  const [search, setSearch] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [showImport, setShowImport] = useState(false);

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;
  const qc = useQueryClient();

  const list = useQuery<SuppressionRow[]>({
    queryKey: ['suppression', tenantId, projectId, channel, search],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<SuppressionRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/suppression`,
        query: {
          channel: channel === 'ALL' ? undefined : channel,
          q: search || undefined,
          limit: 200,
        },
      }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/suppression/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suppression', tenantId, projectId] }),
  });

  const items = list.data ?? [];

  return (
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Suppression list</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Recipients we will never contact. Auto-populated by bounces, complaints, and STOP
            replies; you can add or remove entries manually.
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            disabled={!projectId}
            onClick={() => {
              if (!projectId) return;
              const url = `/api/proxy/v1/tenants/${tenantId}/projects/${projectId}/suppression/export${
                channel === 'ALL' ? '' : `?channel=${channel}`
              }`;
              window.location.href = url;
            }}
          >
            <Download className="size-4" />
            Export CSV
          </Button>
          <Button variant="outline" onClick={() => setShowImport(true)}>
            <Upload className="size-4" />
            Import CSV
          </Button>
          <Button onClick={() => setShowAdd(true)}>
            <Plus className="size-4" />
            Add entry
          </Button>
        </div>
      </header>

      <div className="flex gap-2 flex-wrap">
        {CHANNEL_FILTERS.map((c) => (
          <button
            type="button"
            key={c}
            onClick={() => setChannel(c)}
            className={cn(
              'rounded-full px-3 py-1 text-xs font-medium border transition',
              channel === c
                ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                : 'border-(--color-border) hover:bg-(--color-bg-muted)',
            )}
          >
            {c}
          </button>
        ))}
        <div className="relative ml-auto">
          <Search className="size-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-(--color-fg-muted)" />
          <Input
            className="pl-8 max-w-sm"
            placeholder="Search by identifier…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {showAdd && projectId ? (
        <AddSuppressionCard
          tenantId={tenantId}
          projectId={projectId}
          onClose={() => setShowAdd(false)}
          onAdded={() => qc.invalidateQueries({ queryKey: ['suppression', tenantId, projectId] })}
        />
      ) : null}

      {showImport && projectId ? (
        <ImportSuppressionCard
          tenantId={tenantId}
          projectId={projectId}
          onClose={() => setShowImport(false)}
          onImported={() => qc.invalidateQueries({ queryKey: ['suppression', tenantId, projectId] })}
        />
      ) : null}

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-(--color-bg-muted) text-xs uppercase tracking-wider text-(--color-fg-muted)">
            <tr>
              <th className="px-4 py-2 text-left">Channel</th>
              <th className="px-4 py-2 text-left">Identifier</th>
              <th className="px-4 py-2 text-left">Reason</th>
              <th className="px-4 py-2 text-right">Added</th>
              <th className="w-12" />
            </tr>
          </thead>
          <tbody className="divide-y divide-(--color-border)">
            {list.isLoading ? (
              <tr><td colSpan={5} className="px-4 py-6 text-(--color-fg-muted)">Loading…</td></tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-6 text-(--color-fg-muted)">
                  Nothing suppressed.
                </td>
              </tr>
            ) : (
              items.map((s) => (
                <tr key={s.id} className="hover:bg-(--color-bg-muted)/40">
                  <td className="px-4 py-2 text-xs uppercase tracking-wider text-(--color-fg-muted)">{s.channel}</td>
                  <td className="px-4 py-2 font-mono text-xs">{s.identifier}</td>
                  <td className="px-4 py-2">
                    <span
                      className={cn(
                        'rounded-full px-2 py-0.5 text-[11px] font-medium',
                        s.reason === 'BOUNCE' || s.reason === 'COMPLAINT' || s.reason === 'INVALID'
                          ? 'bg-(--color-danger)/15 text-(--color-danger)'
                          : s.reason === 'OPT_OUT' || s.reason === 'COMPLIANCE'
                            ? 'bg-(--color-warning)/15'
                            : 'bg-(--color-bg-muted)',
                      )}
                    >
                      {s.reason}
                    </span>
                    {s.metadataJson?.note ? (
                      <p className="text-xs text-(--color-fg-muted) mt-0.5">{s.metadataJson.note}</p>
                    ) : null}
                  </td>
                  <td className="px-4 py-2 text-right text-xs text-(--color-fg-muted) tabular-nums">
                    {new Date(s.createdAt).toLocaleDateString()}
                  </td>
                  <td className="px-2">
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        if (window.confirm(`Remove ${s.identifier} from suppression?`)) {
                          remove.mutate(s.id);
                        }
                      }}
                      aria-label="Remove suppression"
                    >
                      <Trash2 className="size-4 text-(--color-danger)" />
                    </Button>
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

function AddSuppressionCard({
  tenantId,
  projectId,
  onClose,
  onAdded,
}: {
  tenantId: string;
  projectId: string;
  onClose: () => void;
  onAdded: () => void;
}) {
  const [channel, setChannel] = useState<'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE'>('EMAIL');
  const [identifier, setIdentifier] = useState('');
  const [reason, setReason] = useState<(typeof REASONS)[number]>('MANUAL');
  const [note, setNote] = useState('');

  const add = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/suppression`,
        body: { channel, identifier, reason, note: note || undefined },
      });
    },
    onSuccess: () => {
      toast.success('Added to suppression list');
      onAdded();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 relative">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h2 className="text-base font-semibold mb-4">Add suppression</h2>
      <div className="grid grid-cols-[140px_1fr_180px] gap-3 items-end">
        <div>
          <Label htmlFor="schan">Channel</Label>
          <select
            id="schan"
            value={channel}
            onChange={(e) => setChannel(e.target.value as typeof channel)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {(['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'] as const).map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="sid">Identifier</Label>
          <Input
            id="sid"
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            placeholder={channel === 'EMAIL' ? 'alex@example.com' : '+15555550123'}
          />
        </div>
        <div>
          <Label htmlFor="srea">Reason</Label>
          <select
            id="srea"
            value={reason}
            onChange={(e) => setReason(e.target.value as typeof reason)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {REASONS.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="mt-3">
        <Label htmlFor="snote">Note (optional)</Label>
        <Textarea
          id="snote"
          rows={2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Why this entry was added — visible to teammates."
        />
      </div>
      <div className="flex justify-end mt-4 gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => add.mutate()} disabled={!identifier.trim() || add.isPending}>
          {add.isPending ? 'Adding…' : 'Add to list'}
        </Button>
      </div>
    </section>
  );
}

interface ImportResult {
  inserted: number;
  updated: number;
  skipped: number;
  diagnostics: {
    line: number;
    identifier: string;
    status: 'INSERTED' | 'UPDATED' | 'SKIPPED';
    message?: string;
  }[];
}

function ImportSuppressionCard({
  tenantId,
  projectId,
  onClose,
  onImported,
}: {
  tenantId: string;
  projectId: string;
  onClose: () => void;
  onImported: () => void;
}) {
  const [csv, setCsv] = useState('');
  const [defaultReason, setDefaultReason] = useState<(typeof REASONS)[number]>('MANUAL');
  const [result, setResult] = useState<ImportResult | null>(null);

  const importMut = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<ImportResult>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/suppression/import`,
        body: { csv, defaultReason },
      });
    },
    onSuccess: (out) => {
      setResult(out);
      const total = out.inserted + out.updated;
      toast.success(
        `Imported ${total.toLocaleString()} entries (${out.inserted} new, ${out.updated} updated, ${out.skipped} skipped)`,
      );
      onImported();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 relative">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h2 className="text-base font-semibold">Import suppression list (CSV)</h2>
      <p className="text-xs text-(--color-fg-muted) mt-1 mb-4">
        CSV header must be{' '}
        <code className="text-[11px]">channel,identifier,reason,note</code>. Reason is optional —
        the default below is applied to rows that omit one. Re-importing the same file is
        idempotent: existing entries are updated, not duplicated.
      </p>

      <div className="grid grid-cols-[1fr_180px] gap-3">
        <div>
          <Label htmlFor="csvbox">CSV contents</Label>
          <Textarea
            id="csvbox"
            rows={10}
            value={csv}
            onChange={(e) => setCsv(e.target.value)}
            placeholder={'channel,identifier,reason,note\nEMAIL,alice@example.com,BOUNCE,\nSMS,+15551234567,OPT_OUT,replied STOP'}
            className="font-mono text-xs"
          />
        </div>
        <div className="space-y-3">
          <div>
            <Label htmlFor="default-reason">Default reason</Label>
            <select
              id="default-reason"
              value={defaultReason}
              onChange={(e) => setDefaultReason(e.target.value as typeof defaultReason)}
              className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
            >
              {REASONS.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          </div>
          <Label className="block">
            <span className="text-xs text-(--color-fg-muted) block mb-1">…or upload a file</span>
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                const text = await file.text();
                setCsv(text);
              }}
              className="block w-full text-xs"
            />
          </Label>
        </div>
      </div>

      <div className="flex justify-end mt-4 gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => importMut.mutate()} disabled={!csv.trim() || importMut.isPending}>
          {importMut.isPending ? 'Importing…' : 'Import'}
        </Button>
      </div>

      {result ? (
        <div className="mt-4 rounded-lg border border-(--color-border) p-3 text-xs">
          <p className="font-medium mb-1">
            {result.inserted} inserted · {result.updated} updated · {result.skipped} skipped
          </p>
          {result.skipped > 0 ? (
            <details className="mt-2">
              <summary className="cursor-pointer text-(--color-fg-muted)">
                Show diagnostics ({result.diagnostics.filter((d) => d.status === 'SKIPPED').length} skipped rows)
              </summary>
              <ul className="mt-2 max-h-40 overflow-y-auto space-y-1 text-[11px] font-mono">
                {result.diagnostics
                  .filter((d) => d.status === 'SKIPPED')
                  .map((d) => (
                    <li key={`${d.line}-${d.identifier}`} className="text-(--color-warning)">
                      line {d.line}: {d.identifier || '(empty)'} — {d.message ?? 'skipped'}
                    </li>
                  ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

'use client';

// Rate limits + budgets — two adjacent surfaces on one settings page.
// Both gate the dispatcher's send loop, but they're conceptually
// different: rate limits cap throughput, budgets cap spend. We keep them
// side by side so an operator setting up a new project sees both at once
// instead of discovering the budget escape hatch days later.

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { AlertTriangle, Plus, Trash2, X, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

const CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'VOICE', 'PUSH'] as const;
const PERIODS = ['DAILY', 'WEEKLY', 'MONTHLY'] as const;
const HARD_ACTIONS = ['ALERT_ONLY', 'THROTTLE', 'HARD_BLOCK'] as const;

interface RateLimit {
  id: string;
  scope: 'TENANT' | 'PROJECT' | 'PROJECT_CHANNEL';
  channel: string | null;
  limitPerSecond: number;
  limitPerMinute: number;
  limitPerDay: number;
  burstSize: number;
  createdAt: string;
}

interface Budget {
  id: string;
  channel: string | null;
  period: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  amountCents: string | number;
  currency: string;
  softPct: number;
  hardAction: 'ALERT_ONLY' | 'THROTTLE' | 'HARD_BLOCK';
  alertEmails: string[];
  alertWebhook: string | null;
}

export default function RateLimitsPage({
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

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Rate limits & budgets</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Throttle the send pipeline + cap spend. Both apply on top of plan-level limits.
        </p>
      </header>

      {projectId ? <RateLimitsSection tenantId={tenantId} projectId={projectId} /> : null}
      {projectId ? <BudgetsSection tenantId={tenantId} projectId={projectId} /> : null}
    </div>
  );
}

// ----------------------- Rate limits ---------------------------------------

function RateLimitsSection({ tenantId, projectId }: { tenantId: string; projectId: string }) {
  const qc = useQueryClient();
  const [showForm, setShowForm] = useState(false);

  const list = useQuery<RateLimit[]>({
    queryKey: ['rate-limits', tenantId, projectId],
    queryFn: () =>
      api<RateLimit[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/rate-limits`,
      }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/rate-limits/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['rate-limits', tenantId, projectId] }),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
      <header className="px-5 py-4 border-b border-(--color-border) flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Zap className="size-4" />
          <h2 className="text-base font-semibold">Rate limits</h2>
        </div>
        <Button size="sm" onClick={() => setShowForm(true)}>
          <Plus className="size-4" />
          New limit
        </Button>
      </header>

      {showForm ? (
        <NewRateLimitCard
          tenantId={tenantId}
          projectId={projectId}
          onClose={() => setShowForm(false)}
          onCreated={() => qc.invalidateQueries({ queryKey: ['rate-limits', tenantId, projectId] })}
        />
      ) : null}

      {list.isLoading ? (
        <p className="px-5 py-6 text-sm text-(--color-fg-muted)">Loading…</p>
      ) : (list.data ?? []).length === 0 ? (
        <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
          No custom rate limits. Plan-level caps still apply.
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted) border-b border-(--color-border)">
            <tr>
              <th className="px-5 py-2 text-left">Scope</th>
              <th className="px-5 py-2 text-left">Channel</th>
              <th className="px-5 py-2 text-right">Per sec</th>
              <th className="px-5 py-2 text-right">Per min</th>
              <th className="px-5 py-2 text-right">Per day</th>
              <th className="px-5 py-2 text-right">Burst</th>
              <th className="w-12" />
            </tr>
          </thead>
          <tbody className="divide-y divide-(--color-border)">
            {list.data!.map((r: RateLimit) => (
              <tr key={r.id}>
                <td className="px-5 py-2 text-xs uppercase tracking-wider">{r.scope}</td>
                <td className="px-5 py-2 font-mono text-xs">{r.channel ?? '*'}</td>
                <td className="px-5 py-2 text-right tabular-nums">{r.limitPerSecond || '—'}</td>
                <td className="px-5 py-2 text-right tabular-nums">{r.limitPerMinute || '—'}</td>
                <td className="px-5 py-2 text-right tabular-nums">{r.limitPerDay || '—'}</td>
                <td className="px-5 py-2 text-right tabular-nums">{r.burstSize || '—'}</td>
                <td className="px-2">
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => {
                      if (window.confirm('Delete this rate limit?')) remove.mutate(r.id);
                    }}
                    aria-label="Delete rate limit"
                  >
                    <Trash2 className="size-4 text-(--color-danger)" />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function NewRateLimitCard({
  tenantId,
  projectId,
  onClose,
  onCreated,
}: {
  tenantId: string;
  projectId: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [scope, setScope] = useState<RateLimit['scope']>('PROJECT');
  const [channel, setChannel] = useState<(typeof CHANNELS)[number] | ''>('');
  const [perSec, setPerSec] = useState('10');
  const [perMin, setPerMin] = useState('300');
  const [perDay, setPerDay] = useState('100000');
  const [burst, setBurst] = useState('20');

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/rate-limits`,
        body: {
          scope,
          channel: scope === 'PROJECT_CHANNEL' && channel ? channel : undefined,
          limitPerSecond: Number(perSec),
          limitPerMinute: Number(perMin),
          limitPerDay: Number(perDay),
          burstSize: Number(burst),
        },
      });
    },
    onSuccess: () => {
      toast.success('Rate limit added');
      onCreated();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="border-b border-(--color-border) p-5 relative bg-(--color-bg-muted)/40">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <div className="grid grid-cols-[160px_160px_1fr_1fr_1fr_120px] gap-3 items-end">
        <div>
          <Label htmlFor="rscope">Scope</Label>
          <select
            id="rscope"
            value={scope}
            onChange={(e) => setScope(e.target.value as RateLimit['scope'])}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            <option value="TENANT">Tenant</option>
            <option value="PROJECT">Project</option>
            <option value="PROJECT_CHANNEL">Project + channel</option>
          </select>
        </div>
        <div>
          <Label htmlFor="rch">Channel</Label>
          <select
            id="rch"
            value={channel}
            disabled={scope !== 'PROJECT_CHANNEL'}
            onChange={(e) => setChannel(e.target.value as typeof channel)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm disabled:opacity-40"
          >
            <option value="">—</option>
            {CHANNELS.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="rps">Per second</Label>
          <Input id="rps" type="number" value={perSec} onChange={(e) => setPerSec(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="rpm">Per minute</Label>
          <Input id="rpm" type="number" value={perMin} onChange={(e) => setPerMin(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="rpd">Per day</Label>
          <Input id="rpd" type="number" value={perDay} onChange={(e) => setPerDay(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="rb">Burst</Label>
          <Input id="rb" type="number" value={burst} onChange={(e) => setBurst(e.target.value)} />
        </div>
      </div>
      <div className="flex justify-end mt-4 gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => create.mutate()} disabled={create.isPending}>
          {create.isPending ? 'Adding…' : 'Add limit'}
        </Button>
      </div>
    </section>
  );
}

// ----------------------- Budgets -------------------------------------------

function BudgetsSection({ tenantId, projectId }: { tenantId: string; projectId: string }) {
  const qc = useQueryClient();
  const [showForm, setShowForm] = useState(false);

  const list = useQuery<Budget[]>({
    queryKey: ['budgets', tenantId, projectId],
    queryFn: () =>
      api<Budget[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/budgets`,
      }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/budgets/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['budgets', tenantId, projectId] }),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
      <header className="px-5 py-4 border-b border-(--color-border) flex items-center justify-between">
        <div className="flex items-center gap-2">
          <AlertTriangle className="size-4" />
          <h2 className="text-base font-semibold">Spend budgets</h2>
        </div>
        <Button size="sm" onClick={() => setShowForm(true)}>
          <Plus className="size-4" />
          New budget
        </Button>
      </header>

      {showForm ? (
        <NewBudgetCard
          tenantId={tenantId}
          projectId={projectId}
          onClose={() => setShowForm(false)}
          onCreated={() => qc.invalidateQueries({ queryKey: ['budgets', tenantId, projectId] })}
        />
      ) : null}

      {list.isLoading ? (
        <p className="px-5 py-6 text-sm text-(--color-fg-muted)">Loading…</p>
      ) : (list.data ?? []).length === 0 ? (
        <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
          No budgets configured. Plan-level spend caps still apply.
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted) border-b border-(--color-border)">
            <tr>
              <th className="px-5 py-2 text-left">Channel</th>
              <th className="px-5 py-2 text-left">Period</th>
              <th className="px-5 py-2 text-right">Cap</th>
              <th className="px-5 py-2 text-right">Soft</th>
              <th className="px-5 py-2 text-left">When hit</th>
              <th className="w-12" />
            </tr>
          </thead>
          <tbody className="divide-y divide-(--color-border)">
            {list.data!.map((b: Budget) => (
              <tr key={b.id}>
                <td className="px-5 py-2 font-mono text-xs">{b.channel ?? '*'}</td>
                <td className="px-5 py-2 text-xs uppercase tracking-wider">{b.period}</td>
                <td className="px-5 py-2 text-right tabular-nums">
                  {(Number(b.amountCents) / 100).toLocaleString(undefined, {
                    style: 'currency',
                    currency: b.currency,
                  })}
                </td>
                <td className="px-5 py-2 text-right tabular-nums">{b.softPct}%</td>
                <td className="px-5 py-2">
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[11px] font-medium',
                      b.hardAction === 'HARD_BLOCK'
                        ? 'bg-(--color-danger)/15 text-(--color-danger)'
                        : b.hardAction === 'THROTTLE'
                          ? 'bg-(--color-warning)/15'
                          : 'bg-(--color-bg-muted)',
                    )}
                  >
                    {b.hardAction}
                  </span>
                </td>
                <td className="px-2">
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => {
                      if (window.confirm('Delete this budget?')) remove.mutate(b.id);
                    }}
                    aria-label="Delete budget"
                  >
                    <Trash2 className="size-4 text-(--color-danger)" />
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function NewBudgetCard({
  tenantId,
  projectId,
  onClose,
  onCreated,
}: {
  tenantId: string;
  projectId: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [channel, setChannel] = useState<(typeof CHANNELS)[number] | ''>('');
  const [period, setPeriod] = useState<(typeof PERIODS)[number]>('MONTHLY');
  const [amountUsd, setAmountUsd] = useState('100');
  const [softPct, setSoftPct] = useState('80');
  const [hardAction, setHardAction] = useState<(typeof HARD_ACTIONS)[number]>('THROTTLE');
  const [emails, setEmails] = useState('');

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/budgets`,
        body: {
          channel: channel || undefined,
          period,
          amountCents: Math.round(Number(amountUsd) * 100),
          softPct: Number(softPct),
          hardAction,
          alertEmails: emails
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
      });
    },
    onSuccess: () => {
      toast.success('Budget added');
      onCreated();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="border-b border-(--color-border) p-5 relative bg-(--color-bg-muted)/40">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <div className="grid grid-cols-[160px_140px_140px_120px_180px] gap-3 items-end">
        <div>
          <Label htmlFor="bch">Channel</Label>
          <select
            id="bch"
            value={channel}
            onChange={(e) => setChannel(e.target.value as typeof channel)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            <option value="">All channels</option>
            {CHANNELS.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="bp">Period</Label>
          <select
            id="bp"
            value={period}
            onChange={(e) => setPeriod(e.target.value as typeof period)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {PERIODS.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="ba" hint="USD">Cap ($)</Label>
          <Input id="ba" type="number" value={amountUsd} onChange={(e) => setAmountUsd(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="bs" hint="Alert at this %">Soft</Label>
          <Input id="bs" type="number" value={softPct} onChange={(e) => setSoftPct(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="bha">When hit</Label>
          <select
            id="bha"
            value={hardAction}
            onChange={(e) => setHardAction(e.target.value as typeof hardAction)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {HARD_ACTIONS.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="mt-3">
        <Label htmlFor="be" hint="Comma-separated. Used for both soft + hard alerts.">
          Alert emails
        </Label>
        <Input id="be" value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="ops@your.co, alerts@your.co" />
      </div>
      <div className="flex justify-end mt-4 gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => create.mutate()} disabled={create.isPending}>
          {create.isPending ? 'Adding…' : 'Add budget'}
        </Button>
      </div>
    </section>
  );
}

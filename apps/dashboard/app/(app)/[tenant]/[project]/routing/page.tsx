'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { ArrowDown, ArrowUp, Filter, Play, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn, formatDate } from '@/lib/utils';

interface Rule {
  id: string;
  name: string;
  description: string | null;
  priority: number;
  enabled: boolean;
  match: Record<string, unknown>;
  action: Record<string, unknown>;
  matchCount: number;
  lastMatchedAt: string | null;
}

export default function RoutingPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();
  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;
  const [showNew, setShowNew] = useState(false);
  const [showSim, setShowSim] = useState(false);

  const list = useQuery<Rule[]>({
    queryKey: ['routing', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<Rule[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/routing/rules`,
      }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/routing/rules/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['routing', tenantId, projectId] }),
  });

  const reorder = useMutation({
    mutationFn: (ids: string[]) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/routing/rules/reorder`,
        body: { ids },
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['routing', tenantId, projectId] }),
  });

  const move = (id: string, direction: -1 | 1) => {
    const rules = list.data ?? [];
    const idx = rules.findIndex((r) => r.id === id);
    const next = idx + direction;
    if (idx < 0 || next < 0 || next >= rules.length) return;
    const newOrder = [...rules];
    [newOrder[idx], newOrder[next]] = [newOrder[next], newOrder[idx]];
    reorder.mutate(newOrder.map((r) => r.id));
  };

  return (
    <div className="space-y-6">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Inbound routing</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Decide what happens when a customer replies. Rules run in order — first match wins.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setShowSim(true)} disabled={!projectId}>
            <Play className="size-4" />
            Simulate
          </Button>
          <Button onClick={() => setShowNew(true)} disabled={!projectId}>
            <Plus className="size-4" />
            New rule
          </Button>
        </div>
      </header>

      {showNew && projectId ? (
        <NewRuleCard
          tenantId={tenantId}
          projectId={projectId}
          onClose={() => setShowNew(false)}
          onCreated={() => {
            setShowNew(false);
            qc.invalidateQueries({ queryKey: ['routing', tenantId, projectId] });
          }}
        />
      ) : null}

      {showSim && projectId ? (
        <SimulateCard
          tenantId={tenantId}
          projectId={projectId}
          rules={list.data ?? []}
          onClose={() => setShowSim(false)}
        />
      ) : null}

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        {list.isLoading ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : !list.data?.length ? (
          <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
            No routing rules. New inbound messages land in the default queue.
          </p>
        ) : (
          <ul className="divide-y divide-(--color-border)">
            {list.data.map((r, idx) => (
              <li key={r.id} className="px-5 py-3 flex items-start gap-3">
                <div className="flex flex-col gap-1 mt-0.5">
                  <button
                    type="button"
                    onClick={() => move(r.id, -1)}
                    disabled={idx === 0 || reorder.isPending}
                    className="text-(--color-fg-muted) hover:text-(--color-fg) disabled:opacity-40"
                    aria-label="Move up"
                  >
                    <ArrowUp className="size-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => move(r.id, 1)}
                    disabled={idx === list.data!.length - 1 || reorder.isPending}
                    className="text-(--color-fg-muted) hover:text-(--color-fg) disabled:opacity-40"
                    aria-label="Move down"
                  >
                    <ArrowDown className="size-3" />
                  </button>
                </div>
                <Filter className="size-4 mt-1 text-(--color-fg-muted)" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-medium">{r.name}</p>
                    {!r.enabled ? (
                      <span className="rounded-full bg-(--color-bg-muted) px-2 py-0.5 text-[10px] uppercase tracking-wider">
                        disabled
                      </span>
                    ) : null}
                  </div>
                  {r.description ? (
                    <p className="text-xs text-(--color-fg-muted) mt-0.5">{r.description}</p>
                  ) : null}
                  <pre className="mt-1.5 text-[11px] text-(--color-fg-muted) bg-(--color-bg-muted)/50 rounded p-2 overflow-x-auto">
                    {JSON.stringify({ match: r.match, action: r.action }, null, 2)}
                  </pre>
                  <p className="text-[11px] text-(--color-fg-muted) mt-1">
                    Matched {r.matchCount.toLocaleString()} times
                    {r.lastMatchedAt
                      ? ` · last ${formatDate(r.lastMatchedAt)}`
                      : ' · never'}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Delete"
                  onClick={() => {
                    if (window.confirm(`Delete "${r.name}"?`)) remove.mutate(r.id);
                  }}
                >
                  <Trash2 className="size-4 text-(--color-danger)" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function NewRuleCard({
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
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [matchJson, setMatchJson] = useState(
    JSON.stringify({ all: [{ channel: 'EMAIL' }, { subjectContains: 'refund' }] }, null, 2),
  );
  const [actionJson, setActionJson] = useState(
    JSON.stringify({ kind: 'ASSIGN_QUEUE', queueName: 'billing' }, null, 2),
  );

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<Rule>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/routing/rules`,
        body: {
          name,
          description: description || undefined,
          match: JSON.parse(matchJson),
          action: JSON.parse(actionJson),
        },
      });
    },
    onSuccess: () => {
      toast.success('Rule created');
      onCreated();
    },
    onError: (err) =>
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  let matchValid = true;
  let actionValid = true;
  try {
    JSON.parse(matchJson);
  } catch {
    matchValid = false;
  }
  try {
    JSON.parse(actionJson);
  } catch {
    actionValid = false;
  }

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
      <h3 className="text-base font-semibold">New routing rule</h3>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Refund replies → Billing queue" />
        </div>
        <div>
          <Label>Description (optional)</Label>
          <Input value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Match</Label>
          <Textarea
            rows={6}
            value={matchJson}
            onChange={(e) => setMatchJson(e.target.value)}
            className={cn('font-mono text-xs', !matchValid && 'border-(--color-danger)')}
          />
        </div>
        <div>
          <Label>Action</Label>
          <Textarea
            rows={6}
            value={actionJson}
            onChange={(e) => setActionJson(e.target.value)}
            className={cn('font-mono text-xs', !actionValid && 'border-(--color-danger)')}
          />
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button
          onClick={() => create.mutate()}
          disabled={create.isPending || !name.trim() || !matchValid || !actionValid}
        >
          {create.isPending ? 'Creating…' : 'Create rule'}
        </Button>
      </div>
    </section>
  );
}

function SimulateCard({
  tenantId,
  projectId,
  rules,
  onClose,
}: {
  tenantId: string;
  projectId: string;
  rules: Rule[];
  onClose: () => void;
}) {
  const [envJson, setEnvJson] = useState(
    JSON.stringify(
      {
        channel: 'EMAIL',
        to: 'support@your-domain.com',
        from: 'angry-customer@example.com',
        subject: 'Where is my refund?',
        body: 'I emailed last week about a refund and have not heard back.',
      },
      null,
      2,
    ),
  );
  const [result, setResult] = useState<{
    ruleId: string | null;
    ruleName: string | null;
    action: Record<string, unknown>;
    matched: boolean;
  } | null>(null);

  const run = useMutation({
    mutationFn: () =>
      api<{ ruleId: string | null; ruleName: string | null; action: Record<string, unknown>; matched: boolean }>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/routing/rules/simulate`,
        body: { envelope: JSON.parse(envJson) },
      }),
    onSuccess: setResult,
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-base font-semibold">Simulate routing</h3>
        <Button variant="ghost" size="sm" onClick={onClose}>Close</Button>
      </div>
      <p className="text-xs text-(--color-fg-muted)">
        Paste a sample inbound envelope; we'll show which of your{' '}
        {rules.length.toLocaleString()} rule{rules.length === 1 ? '' : 's'} matches first.
      </p>
      <Textarea
        rows={10}
        value={envJson}
        onChange={(e) => setEnvJson(e.target.value)}
        className="font-mono text-xs"
      />
      <div className="flex justify-end">
        <Button onClick={() => run.mutate()} disabled={run.isPending}>
          {run.isPending ? 'Running…' : 'Simulate'}
        </Button>
      </div>
      {result ? (
        <div
          className={cn(
            'rounded-lg border p-3 text-sm',
            result.matched
              ? 'border-(--color-success)/30 bg-(--color-success)/5'
              : 'border-(--color-warning)/30 bg-(--color-warning)/5',
          )}
        >
          {result.matched ? (
            <>
              <p className="font-medium">Matched rule: {result.ruleName}</p>
              <pre className="text-[11px] mt-2">{JSON.stringify(result.action, null, 2)}</pre>
            </>
          ) : (
            <p>No rule matched. Falls through to default queue.</p>
          )}
        </div>
      ) : null}
    </section>
  );
}

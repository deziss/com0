'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { GitBranch, PlayCircle, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { JsonEditor } from '@/components/compose/json-editor';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

interface Workflow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  activeVersionId: string | null;
  triggersJson: Record<string, unknown> | null;
  updatedAt: string;
}

interface WorkflowRun {
  id: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED' | 'AWAITING_SIGNAL';
  triggerSource: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

const STARTER_DSL = {
  start: 'lookup',
  nodes: [
    { id: 'lookup', kind: 'lookup_contact', args: { email: '{{input.email}}' }, next: 'send' },
    {
      id: 'send',
      kind: 'send_message',
      args: {
        channel: 'EMAIL',
        to: '{{input.email}}',
        body: { subject: 'Hi {{output.lookup.firstName}}', text: 'Welcome.' },
      },
      next: 'end',
    },
    { id: 'end', kind: 'end' },
  ],
};

export default function WorkflowsPage({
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

  const list = useQuery<Workflow[]>({
    queryKey: ['workflows', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<Workflow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/workflows`,
      }),
  });

  const [showCreate, setShowCreate] = useState(false);
  const [selectedRunsFor, setSelectedRunsFor] = useState<string | null>(null);

  const runs = useQuery<WorkflowRun[]>({
    queryKey: ['workflow-runs', selectedRunsFor],
    enabled: Boolean(selectedRunsFor),
    queryFn: () =>
      api<WorkflowRun[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/workflows/${selectedRunsFor}/runs`,
      }),
    refetchInterval: 5_000,
  });

  return (
    <div className="grid grid-cols-[1fr_400px] gap-4">
      <section className="space-y-4">
        <header className="flex items-end justify-between">
          <div>
            <h1 className="text-2xl font-semibold">Workflows</h1>
            <p className="text-sm text-(--color-fg-muted)">
              Visual orchestrators executed by Temporal. Start with the JSON DSL; a React Flow
              editor lands next.
            </p>
          </div>
          <Button onClick={() => setShowCreate(true)}>
            <Plus className="size-4" />
            New workflow
          </Button>
        </header>

        {showCreate && projectId ? (
          <CreateWorkflowCard
            tenantId={tenantId}
            projectId={projectId}
            onClose={() => setShowCreate(false)}
            onCreated={() => qc.invalidateQueries({ queryKey: ['workflows', tenantId, projectId] })}
          />
        ) : null}

        {list.isLoading ? (
          <p className="text-sm text-(--color-fg-muted)">Loading…</p>
        ) : (list.data ?? []).length === 0 ? (
          <div className="rounded-xl border border-dashed border-(--color-border) p-8 text-center">
            <GitBranch className="size-8 mx-auto text-(--color-fg-muted)" />
            <p className="mt-3 text-sm font-medium">No workflows yet</p>
            <p className="text-xs text-(--color-fg-muted) max-w-sm mx-auto">
              Workflows trigger from inbound events (message received, agent run completed) or
              manually via API. Start with a small one.
            </p>
          </div>
        ) : (
          <div className="grid gap-3">
            {list.data!.map((w) => (
              <article
                key={w.id}
                className={cn(
                  'rounded-xl border p-4 cursor-pointer transition',
                  selectedRunsFor === w.id
                    ? 'border-(--color-brand-600) bg-(--color-bg-elevated)'
                    : 'border-(--color-border) bg-(--color-bg-elevated) hover:border-(--color-fg-muted)',
                )}
                onClick={() => setSelectedRunsFor(w.id)}
                onDoubleClick={() => {
                  window.location.href = `/${tenant}/${project}/workflows/${w.id}`;
                }}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="font-medium">{w.name}</p>
                      <code className="text-xs font-mono text-(--color-fg-muted) bg-(--color-bg-muted) px-1.5 py-0.5 rounded">
                        {w.slug}
                      </code>
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[10px] uppercase tracking-wider font-medium',
                          w.status === 'PUBLISHED'
                            ? 'bg-(--color-success)/15 text-(--color-success)'
                            : w.status === 'ARCHIVED'
                              ? 'bg-(--color-bg-muted)'
                              : 'bg-(--color-warning)/15',
                        )}
                      >
                        {w.status}
                      </span>
                    </div>
                    {w.description ? (
                      <p className="text-sm text-(--color-fg-muted) mt-0.5">{w.description}</p>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    <a
                      href={`/${tenant}/${project}/workflows/${w.id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="text-xs text-(--color-brand-600) hover:underline"
                    >
                      Edit
                    </a>
                    <TriggerButton
                      tenantId={tenantId}
                      projectId={projectId!}
                      workflowId={w.id}
                      disabled={w.status !== 'PUBLISHED'}
                    />
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <aside className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) sticky top-6 self-start max-h-[calc(100vh-3rem)] flex flex-col overflow-hidden">
        <header className="px-4 py-3 border-b border-(--color-border)">
          <h2 className="text-base font-semibold">Recent runs</h2>
          <p className="text-xs text-(--color-fg-muted)">
            {selectedRunsFor ? 'Last 50 runs' : 'Pick a workflow to see runs'}
          </p>
        </header>
        <div className="overflow-y-auto flex-1">
          {selectedRunsFor && runs.data
            ? runs.data.length === 0
              ? <p className="p-4 text-sm text-(--color-fg-muted)">No runs yet.</p>
              : (
                <ul className="divide-y divide-(--color-border)">
                  {runs.data.map((r) => (
                    <li key={r.id} className="px-4 py-3 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            'rounded-full px-2 py-0.5 text-[11px] font-medium',
                            r.status === 'COMPLETED'
                              ? 'bg-(--color-success)/15 text-(--color-success)'
                              : r.status === 'RUNNING'
                                ? 'bg-(--color-brand-500)/15 text-(--color-brand-700)'
                                : 'bg-(--color-danger)/15 text-(--color-danger)',
                          )}
                        >
                          {r.status}
                        </span>
                        <time className="text-[11px] text-(--color-fg-muted) tabular-nums">
                          {new Date(r.startedAt).toLocaleTimeString()}
                        </time>
                      </div>
                      <p className="text-xs text-(--color-fg-muted) mt-1">
                        {r.triggerSource ?? 'manual'}
                      </p>
                      {r.errorMessage ? (
                        <p className="text-xs text-(--color-danger) mt-1 truncate" title={r.errorMessage}>
                          {r.errorMessage}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )
            : null}
        </div>
      </aside>
    </div>
  );
}

function TriggerButton({
  tenantId,
  projectId,
  workflowId,
  disabled,
}: {
  tenantId: string;
  projectId: string;
  workflowId: string;
  disabled: boolean;
}) {
  const trigger = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/workflows/${workflowId}/trigger`,
        body: { input: { source: 'dashboard' }, triggerSource: 'manual-test' },
      });
    },
    onSuccess: () => toast.success('Run started'),
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={disabled || trigger.isPending}
      onClick={(e) => {
        e.stopPropagation();
        trigger.mutate();
      }}
    >
      <PlayCircle className="size-4" />
      Run
    </Button>
  );
}

function CreateWorkflowCard({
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
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [dsl, setDsl] = useState<Record<string, unknown>>(STARTER_DSL);
  const [dslOk, setDslOk] = useState(true);

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<Workflow>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/workflows`,
        body: {
          name,
          slug: slug || slugify(name),
          description: description || undefined,
          dsl,
        },
      });
    },
    onSuccess: () => {
      toast.success('Workflow created');
      onCreated();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
      <header className="flex items-center justify-between">
        <h2 className="text-base font-semibold">New workflow</h2>
        <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      </header>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="wname">Name</Label>
          <Input id="wname" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="wslug">Slug</Label>
          <Input id="wslug" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder={slugify(name)} />
        </div>
        <div className="col-span-2">
          <Label htmlFor="wdesc">Description</Label>
          <Input id="wdesc" value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
      </div>
      <div>
        <Label htmlFor="wdsl" hint="JSON DSL. React Flow editor coming next.">
          DSL
        </Label>
        <JsonEditor value={dsl} onChange={(next, _t, ok) => { setDslOk(ok); if (ok) setDsl(next as Record<string, unknown>); }} rows={12} />
      </div>
      <div className="flex justify-end">
        <Button onClick={() => create.mutate()} disabled={!name.trim() || !dslOk || create.isPending}>
          {create.isPending ? 'Creating…' : 'Create'}
        </Button>
      </div>
    </section>
  );
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

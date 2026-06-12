'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Plus, Trash2, Wrench, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import { JsonEditor } from '@/components/compose/json-editor';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

interface AgentTool {
  id: string;
  slug: string;
  name: string;
  kind: 'BUILTIN' | 'HTTP_OPENAPI' | 'WEBHOOK';
  description: string | null;
  configJson: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
}

const STARTER_HTTP_CONFIG = {
  url: 'https://your-app.com/com0/tools/lookup',
  method: 'POST',
  headers: { Authorization: 'Bearer YOUR_TOKEN' },
  schema: {
    type: 'object',
    required: ['orderId'],
    properties: { orderId: { type: 'string' } },
  },
};

const STARTER_WEBHOOK_CONFIG = {
  url: 'https://your-app.com/com0/webhooks/order-tool',
  signingSecret: 'whsec_replace-me',
  schema: { type: 'object' },
};

export default function ToolsPage({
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
  const [showCreate, setShowCreate] = useState(false);

  const list = useQuery<AgentTool[]>({
    queryKey: ['agent-tools', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<AgentTool[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/agent-tools`,
      }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/agent-tools/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['agent-tools', tenantId, projectId] }),
  });

  const toggle = useMutation({
    mutationFn: (t: AgentTool) => {
      if (!projectId) throw new Error('Project not loaded');
      return api<AgentTool>({
        method: 'PATCH',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/agent-tools/${t.id}`,
        body: { enabled: !t.enabled },
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['agent-tools', tenantId, projectId] }),
  });

  return (
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Agent tools</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Custom HTTP / webhook tools your agents can call mid-run. The four built-ins
            (<code>send_message</code>, <code>lookup_contact</code>, <code>query_kb</code>,{' '}
            <code>transfer_to_human</code>) are always available — you don't register them here.
          </p>
        </div>
        <Button onClick={() => setShowCreate(true)}>
          <Plus className="size-4" />
          New tool
        </Button>
      </header>

      {showCreate && projectId ? (
        <CreateToolCard
          tenantId={tenantId}
          projectId={projectId}
          onClose={() => setShowCreate(false)}
          onCreated={() => qc.invalidateQueries({ queryKey: ['agent-tools', tenantId, projectId] })}
        />
      ) : null}

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        {list.isLoading ? (
          <p className="px-5 py-6 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : (list.data ?? []).length === 0 ? (
          <div className="px-5 py-10 text-center">
            <Wrench className="size-8 mx-auto text-(--color-fg-muted)" />
            <p className="mt-3 text-sm font-medium">No custom tools yet</p>
            <p className="text-xs text-(--color-fg-muted) max-w-sm mx-auto">
              Add a tool whose <code>slug</code> matches an entry in an agent's allowedTools list
              to expose it during runs.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-(--color-border)">
            {list.data!.map((t) => (
              <article
                key={t.id}
                className="px-5 py-4 grid grid-cols-[1fr_auto_auto_auto] items-center gap-4"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="font-medium">{t.name}</p>
                    <code className="text-xs font-mono text-(--color-fg-muted) bg-(--color-bg-muted) px-1.5 py-0.5 rounded">
                      {t.slug}
                    </code>
                  </div>
                  {t.description ? (
                    <p className="text-sm text-(--color-fg-muted) mt-0.5">{t.description}</p>
                  ) : null}
                  <p className="text-[11px] text-(--color-fg-muted) font-mono mt-1">
                    {t.kind} ·{' '}
                    {(t.configJson as { url?: string }).url ?? '—'}
                  </p>
                </div>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[11px] font-medium',
                    t.kind === 'HTTP_OPENAPI'
                      ? 'bg-(--color-brand-500)/15 text-(--color-brand-700)'
                      : 'bg-(--color-warning)/15',
                  )}
                >
                  {t.kind}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => toggle.mutate(t)}
                  className={
                    t.enabled
                      ? 'text-(--color-success)'
                      : 'text-(--color-fg-muted)'
                  }
                >
                  {t.enabled ? 'Enabled' : 'Disabled'}
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    if (window.confirm(`Delete tool "${t.slug}"?`)) remove.mutate(t.id);
                  }}
                  aria-label="Delete tool"
                >
                  <Trash2 className="size-4 text-(--color-danger)" />
                </Button>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function CreateToolCard({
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
  const [kind, setKind] = useState<'HTTP_OPENAPI' | 'WEBHOOK'>('HTTP_OPENAPI');
  const [config, setConfig] = useState<Record<string, unknown>>(STARTER_HTTP_CONFIG);
  const [configValid, setConfigValid] = useState(true);

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<AgentTool>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/agent-tools`,
        body: {
          slug: slug || slugify(name),
          name,
          kind,
          description: description || undefined,
          config,
        },
      });
    },
    onSuccess: () => {
      toast.success('Tool registered');
      onCreated();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 relative space-y-4">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h2 className="text-base font-semibold">New tool</h2>
      <div className="grid grid-cols-[1fr_1fr_180px] gap-3">
        <div>
          <Label htmlFor="tn">Name</Label>
          <Input id="tn" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="ts" hint="Lower-snake. Agents reference by slug.">Slug</Label>
          <Input id="ts" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder={slugify(name)} />
        </div>
        <div>
          <Label htmlFor="tk">Kind</Label>
          <select
            id="tk"
            value={kind}
            onChange={(e) => {
              const v = e.target.value as 'HTTP_OPENAPI' | 'WEBHOOK';
              setKind(v);
              setConfig(v === 'HTTP_OPENAPI' ? STARTER_HTTP_CONFIG : STARTER_WEBHOOK_CONFIG);
            }}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            <option value="HTTP_OPENAPI">HTTP / OpenAPI</option>
            <option value="WEBHOOK">Webhook</option>
          </select>
        </div>
      </div>
      <div>
        <Label htmlFor="td">Description</Label>
        <Textarea
          id="td"
          rows={2}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="What this tool does — shown to the LLM in its tool list."
        />
      </div>
      <div>
        <Label
          htmlFor="tc"
          hint={
            kind === 'HTTP_OPENAPI'
              ? 'JSON. URL, method, headers, schema (JSON Schema for input).'
              : 'JSON. URL + signing secret. The LLM sends args as the request body.'
          }
        >
          Config
        </Label>
        <JsonEditor
          value={config}
          onChange={(next, _t, ok) => {
            setConfigValid(ok);
            if (ok) setConfig(next as Record<string, unknown>);
          }}
          rows={12}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button
          onClick={() => create.mutate()}
          disabled={!name.trim() || !configValid || create.isPending}
        >
          {create.isPending ? 'Creating…' : 'Create tool'}
        </Button>
      </div>
    </section>
  );
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

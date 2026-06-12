'use client';

import { use, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Copy, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { formatDate } from '@/lib/utils';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  permissions: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

interface CreateResponse {
  id: string;
  name: string;
  prefix: string;
  /** Full plaintext secret — shown ONCE here. */
  secret: string;
}

export default function ApiKeysPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const router = useRouter();

  const { data: projectData, loading: projectLoading } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;
  const tenantId = tenant;

  const qc = useQueryClient();

  const list = useQuery<ApiKeyRow[]>({
    queryKey: ['apiKeys', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<ApiKeyRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/api-keys`,
      }),
  });

  const [name, setName] = useState('');
  const [env, setEnv] = useState<'live' | 'test'>('test');
  const [justCreated, setJustCreated] = useState<CreateResponse | null>(null);

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<CreateResponse>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/api-keys`,
        body: { name, env },
      });
    },
    onSuccess: (created) => {
      setJustCreated(created);
      setName('');
      qc.invalidateQueries({ queryKey: ['apiKeys', tenantId, projectId] });
    },
    onError: (err) => {
      const msg = err instanceof Com0Error ? err.message : (err as Error).message;
      toast.error(msg);
    },
  });

  const revoke = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/api-keys/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['apiKeys', tenantId, projectId] }),
  });

  if (projectLoading) {
    return (
      <div className="flex h-[50vh] items-center justify-center">
        <div className="flex items-center gap-2 text-(--color-fg-muted)">
          <span className="size-4 rounded-full border-2 border-(--color-brand-500) border-t-transparent animate-spin"></span>
          <span>Loading API keys…</span>
        </div>
      </div>
    );
  }

  if (projectData && !projectData.project) {
    return (
      <div className="flex h-[50vh] flex-col items-center justify-center space-y-4">
        <h2 className="text-xl font-semibold">Project not found</h2>
        <p className="text-sm text-(--color-fg-muted)">
          The project "{project}" could not be found or you don't have access.
        </p>
        <Button variant="outline" onClick={() => router.push('/')}>
          Return to Dashboard
        </Button>
      </div>
    );
  }



  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">API keys</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Project-scoped credentials for the Com0 SDKs and direct REST/GraphQL access.
        </p>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
        <div className="grid grid-cols-[1fr_140px_auto] gap-3 items-end">
          <div>
            <Label htmlFor="name">Name</Label>
            <Input
              id="name"
              placeholder="Production server"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="env">Environment</Label>
            <select
              id="env"
              value={env}
              onChange={(e) => setEnv(e.target.value as 'live' | 'test')}
              className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
            >
              <option value="test">test</option>
              <option value="live">live</option>
            </select>
          </div>
          <Button onClick={() => create.mutate()} disabled={!name.trim() || create.isPending}>
            {create.isPending ? 'Creating…' : 'Create key'}
          </Button>
        </div>

        {justCreated ? (
          <div className="rounded-lg border border-(--color-warning) bg-(--color-warning)/5 p-4 space-y-2">
            <p className="text-sm font-medium">
              Copy the secret now — it won't be shown again.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 rounded-md bg-(--color-bg) border border-(--color-border) px-3 py-2 text-xs font-mono break-all">
                {justCreated.secret}
              </code>
              <Button
                variant="outline"
                size="icon"
                onClick={() => {
                  void navigator.clipboard.writeText(justCreated.secret);
                  toast.success('Copied');
                }}
                aria-label="Copy secret"
              >
                <Copy className="size-4" />
              </Button>
              <Button variant="ghost" onClick={() => setJustCreated(null)}>
                Done
              </Button>
            </div>
            <p className="text-xs text-(--color-fg-muted)">
              Prefix <code>{justCreated.prefix}</code> · {justCreated.name}
            </p>
          </div>
        ) : null}
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        <header className="px-5 py-4 border-b border-(--color-border)">
          <h2 className="text-base font-semibold">Active keys</h2>
        </header>
        <div className="divide-y divide-(--color-border)">
          {list.isLoading ? (
            <p className="px-5 py-6 text-sm text-(--color-fg-muted)">Loading…</p>
          ) : (list.data ?? []).length === 0 ? (
            <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
              No keys yet. Create one above to start sending.
            </p>
          ) : (
            list.data!.map((k) => (
              <div
                key={k.id}
                className="grid grid-cols-[1fr_auto_auto_auto] items-center gap-4 px-5 py-3"
              >
                <div className="space-y-0.5 min-w-0">
                  <p className="font-medium truncate">{k.name}</p>
                  <p className="text-xs font-mono text-(--color-fg-muted) truncate">{k.prefix}…</p>
                </div>
                <span className="text-xs text-(--color-fg-muted) tabular-nums">
                  {k.lastUsedAt ? `Used ${formatDate(k.lastUsedAt)}` : 'Never used'}
                </span>
                <span className="text-xs text-(--color-fg-muted) tabular-nums">
                  Created {formatDate(k.createdAt)}
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    if (window.confirm(`Revoke "${k.name}"? This cannot be undone.`)) {
                      revoke.mutate(k.id);
                    }
                  }}
                  aria-label={`Revoke ${k.name}`}
                >
                  <Trash2 className="size-4 text-(--color-danger)" />
                </Button>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

'use client';

import { use, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  env: string;
}

export default function GeneralSettingsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const router = useRouter();
  const qc = useQueryClient();

  const { data: projectData, loading: projectLoading } = useApolloQuery<{
    project: { id: string; slug: string; name: string; env: string } | null;
  }>(PROJECT_BY_SLUG, { variables: { tenantId: tenant, slug: project } });
  const projectId = projectData?.project?.id;

  // Full row (incl. description) from REST — single source for the editable
  // fields. Seeded once it lands.
  const detail = useQuery<ProjectRow>({
    queryKey: ['project', tenant, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<ProjectRow>({ method: 'GET', path: `/v1/tenants/${tenant}/projects/${projectId}` }),
  });

  if (projectLoading) {
    return (
      <div className="flex h-[50vh] items-center justify-center">
        <div className="flex items-center gap-2 text-(--color-fg-muted)">
          <span className="size-4 rounded-full border-2 border-(--color-brand-500) border-t-transparent animate-spin"></span>
          <span>Loading project settings…</span>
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

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  useEffect(() => {
    if (detail.data) {
      setName(detail.data.name ?? '');
      setDescription(detail.data.description ?? '');
    }
  }, [detail.data]);

  const dirty =
    detail.data != null &&
    (name.trim() !== (detail.data.name ?? '') ||
      description.trim() !== (detail.data.description ?? ''));

  const save = useMutation({
    mutationFn: () =>
      api<ProjectRow>({
        method: 'PATCH',
        path: `/v1/tenants/${tenant}/projects/${projectId}`,
        body: { name: name.trim(), description: description.trim() },
      }),
    onSuccess: () => {
      toast.success('Project updated');
      qc.invalidateQueries({ queryKey: ['project', tenant, projectId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const archive = useMutation({
    mutationFn: () =>
      api<void>({ method: 'DELETE', path: `/v1/tenants/${tenant}/projects/${projectId}` }),
    onSuccess: () => {
      toast.success('Project archived');
      router.push(`/${tenant}`);
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const p = detail.data ?? projectData?.project ?? null;

  function copy(s: string) {
    void navigator.clipboard.writeText(s);
    toast.success('Copied');
  }

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-2xl font-semibold">General</h1>
        <p className="text-sm text-(--color-fg-muted)">Project basics + API endpoints.</p>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
        <div className="grid grid-cols-2 gap-4">
          <div>
            <Label htmlFor="pname">Name</Label>
            <Input
              id="pname"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={!detail.data}
            />
          </div>
          <div>
            <Label htmlFor="pslug">Slug</Label>
            <Input id="pslug" value={p?.slug ?? ''} disabled />
          </div>
          <div className="col-span-2">
            <Label htmlFor="pdesc">Description</Label>
            <Input
              id="pdesc"
              value={description}
              placeholder="What this project is for"
              onChange={(e) => setDescription(e.target.value)}
              disabled={!detail.data}
            />
          </div>
          <div>
            <Label htmlFor="penv">Environment</Label>
            <Input id="penv" value={p?.env ?? ''} disabled />
          </div>
          <div>
            <Label htmlFor="pid">Project ID</Label>
            <div className="flex gap-2">
              <Input id="pid" value={p?.id ?? ''} disabled className="font-mono text-xs" />
              <Button variant="outline" size="icon" onClick={() => p && copy(p.id)}>
                <Copy className="size-4" />
              </Button>
            </div>
          </div>
        </div>
        <div className="flex justify-end">
          <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
            {save.isPending ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
        <header>
          <h2 className="text-base font-semibold">Endpoints</h2>
          <p className="text-xs text-(--color-fg-muted)">Where the SDKs and webhooks point.</p>
        </header>
        <Endpoint label="REST API" value={endpointURL('/v1')} />
        <Endpoint label="GraphQL" value={endpointURL('/graphql')} />
        <Endpoint label="Realtime (WebSocket)" value={realtimeURL()} />
        <Endpoint label="Inbound webhooks" value={endpointURL(`/v1/inbound/${p?.id ?? ''}`)} />
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <header className="mb-3">
          <h2 className="text-base font-semibold">Danger zone</h2>
          <p className="text-xs text-(--color-fg-muted)">Destructive actions are audit-logged.</p>
        </header>
        <div className="flex items-center justify-between rounded-lg border border-(--color-danger)/30 p-3">
          <div>
            <p className="text-sm font-medium">Archive project</p>
            <p className="text-xs text-(--color-fg-muted)">
              Sends will fail; data stays addressable for 30 days then is purged.
            </p>
          </div>
          <Button
            variant="destructive"
            disabled={!projectId || archive.isPending}
            onClick={() => {
              if (
                window.confirm(
                  `Archive "${p?.name ?? project}"? Sends will stop immediately. This can't be undone from the dashboard.`,
                )
              ) {
                archive.mutate();
              }
            }}
          >
            {archive.isPending ? 'Archiving…' : 'Archive'}
          </Button>
        </div>
      </section>
    </div>
  );
}

function Endpoint({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <Label htmlFor={label}>{label}</Label>
      <div className="flex gap-2">
        <Input id={label} value={value} readOnly className="font-mono text-xs" />
        <Button
          variant="outline"
          size="icon"
          onClick={() => {
            void navigator.clipboard.writeText(value);
            toast.success('Copied');
          }}
        >
          <Copy className="size-4" />
        </Button>
      </div>
    </div>
  );
}

function endpointURL(path: string): string {
  const base =
    typeof window !== 'undefined' && process.env.NEXT_PUBLIC_API_BASE_URL
      ? process.env.NEXT_PUBLIC_API_BASE_URL
      : 'https://api.com0.dev';
  return base.replace(/\/$/, '') + path;
}

function realtimeURL(): string {
  const base =
    typeof window !== 'undefined' && process.env.NEXT_PUBLIC_REALTIME_URL
      ? process.env.NEXT_PUBLIC_REALTIME_URL
      : 'wss://realtime.com0.dev';
  return base.replace(/\/$/, '') + '/ws';
}

'use client';

import { use } from 'react';
import { useQuery } from '@apollo/client';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

export default function GeneralSettingsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);

  const { data: projectData } = useQuery<{
    project: { id: string; slug: string; name: string; env: string } | null;
  }>(PROJECT_BY_SLUG, { variables: { tenantId: tenant, slug: project } });
  const p = projectData?.project;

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
            <Input id="pname" value={p?.name ?? ''} disabled />
          </div>
          <div>
            <Label htmlFor="pslug">Slug</Label>
            <Input id="pslug" value={p?.slug ?? ''} disabled />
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
          <Button variant="destructive" disabled>
            Archive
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

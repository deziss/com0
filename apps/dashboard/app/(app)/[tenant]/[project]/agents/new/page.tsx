'use client';

import { use, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { AgentForm, emptyValues, type AgentFormValues } from '@/components/compose/agent-form';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

export default function NewAgentPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const router = useRouter();

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const [values, setValues] = useState<AgentFormValues>(emptyValues);
  const [valid, setValid] = useState(false);

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<{ id: string; slug: string }>({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/agents`,
        body: {
          slug: values.slug || slugify(values.name),
          name: values.name,
          description: values.description || undefined,
          kind: values.kind,
          systemPrompt: values.systemPrompt,
          modelRef: values.modelRef,
          modelParams: values.modelParams,
          allowedTools: values.allowedTools,
          channels: values.channels,
        },
      });
    },
    onSuccess: (a) => {
      toast.success(`Agent ${a.slug} created`);
      router.push(`/${tenant}/${project}/agents/${a.id}`);
    },
    onError: (err) =>
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <div className="space-y-5 max-w-4xl">
      <header>
        <h1 className="text-2xl font-semibold">New agent</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Configure once, invoke from API or trigger from inbound channels.
        </p>
      </header>
      <AgentForm onChange={(v, ok) => { setValues(v); setValid(ok); }} />
      <footer className="flex justify-end gap-2">
        <Button variant="outline" onClick={() => router.push(`/${tenant}/${project}/agents`)}>
          Cancel
        </Button>
        <Button onClick={() => create.mutate()} disabled={!valid || create.isPending || !projectId}>
          {create.isPending ? 'Creating…' : 'Create agent'}
        </Button>
      </footer>
    </div>
  );
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AgentForm, emptyValues, type AgentFormValues } from '@/components/compose/agent-form';
import { AgentGraphCanvas } from '@/components/workflow/agent-graph-canvas';
import { EvalSuitePanel } from '@/components/evals/eval-suite-panel';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

interface AgentRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  kind: AgentFormValues['kind'];
  systemPrompt: string;
  modelRef: string;
  modelParamsJson: Record<string, unknown> | null;
  allowedTools: string[];
  channels: string[];
  enabled: boolean;
  activeVersionId: string | null;
}

export default function EditAgentPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string; id: string }>;
}) {
  const { tenant, project, id } = use(params);
  const qc = useQueryClient();

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const agent = useQuery<AgentRow>({
    queryKey: ['agent', tenant, projectId, id],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<AgentRow>({
        method: 'GET',
        path: `/v1/tenants/${tenant}/projects/${projectId}/agents/${id}`,
      }),
  });

  const [values, setValues] = useState<AgentFormValues | null>(null);
  const [valid, setValid] = useState(true);

  const initial: Partial<AgentFormValues> | undefined = agent.data
    ? {
        slug: agent.data.slug,
        name: agent.data.name,
        description: agent.data.description ?? '',
        kind: agent.data.kind,
        systemPrompt: agent.data.systemPrompt,
        modelRef: agent.data.modelRef,
        modelParams: (agent.data.modelParamsJson ?? emptyValues.modelParams) as Record<string, unknown>,
        allowedTools: agent.data.allowedTools ?? [],
        channels: agent.data.channels ?? [],
      }
    : undefined;

  const save = useMutation({
    mutationFn: (v: AgentFormValues) => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api<AgentRow>({
        method: 'PATCH',
        path: `/v1/tenants/${tenant}/projects/${projectId}/agents/${id}`,
        body: {
          name: v.name,
          description: v.description || undefined,
          systemPrompt: v.systemPrompt,
          modelRef: v.modelRef,
          modelParams: v.modelParams,
          allowedTools: v.allowedTools,
          channels: v.channels,
        },
      });
    },
    onSuccess: () => {
      toast.success('Agent saved');
      qc.invalidateQueries({ queryKey: ['agent', tenant, projectId, id] });
    },
    onError: (err) =>
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const toggleEnabled = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api<AgentRow>({
        method: 'PATCH',
        path: `/v1/tenants/${tenant}/projects/${projectId}/agents/${id}`,
        body: { enabled: !agent.data?.enabled },
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['agent', tenant, projectId, id] }),
  });

  if (agent.isLoading || !agent.data) {
    return <p className="text-sm text-(--color-fg-muted)">Loading…</p>;
  }

  return (
    <div className="space-y-5 max-w-4xl">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">{agent.data.name}</h1>
          <p className="text-sm text-(--color-fg-muted)">
            <code className="font-mono text-xs bg-(--color-bg-muted) px-1.5 py-0.5 rounded">
              {agent.data.slug}
            </code>
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => toggleEnabled.mutate()}>
            {agent.data.enabled ? 'Disable' : 'Enable'}
          </Button>
          <Button
            onClick={() => values && save.mutate(values)}
            disabled={!values || !valid || save.isPending}
          >
            <Save className="size-4" />
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </header>

      <AgentForm
        initial={initial}
        slugLocked
        onChange={(v, ok) => { setValues(v); setValid(ok); }}
      />

      <section className="space-y-2">
        <header>
          <h2 className="text-lg font-semibold">Reasoning graph</h2>
          <p className="text-sm text-(--color-fg-muted)">
            Visual editor for the LangGraph state-graph driving this agent. Double-click a node
            to mark it as the entry point.
          </p>
        </header>
        <AgentGraphCanvas tenantId={tenant} projectId={projectId || ''} agentId={id} />
      </section>

      <EvalSuitePanel tenantId={tenant} projectId={projectId || ''} agentId={id} />
    </div>
  );
}

'use client';

import { use, useState } from 'react';
import { useRouter } from 'next/navigation';
import { gql, useQuery } from '@apollo/client';
import Link from 'next/link';
import { Bot, ChevronRight, Cpu, MessageSquare } from 'lucide-react';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';

const AGENTS = gql`
  query Agents($projectId: String!) {
    agents(projectId: $projectId) {
      id
      slug
      name
      description
      kind
      modelRef
      enabled
      allowedTools
      channels
      recentRunCount
      updatedAt
    }
  }
`;

const AGENT_RUNS = gql`
  query AgentRuns($agentId: String!) {
    agentRuns(agentId: $agentId, limit: 25) {
      id
      status
      triggerSource
      errorMessage
      tokensInput
      tokensOutput
      startedAt
      finishedAt
    }
  }
`;

interface AgentRow {
  id: string;
  slug: string;
  name: string;
  description?: string | null;
  kind: 'AUTORESPONDER' | 'IVR_VOICE' | 'COPILOT' | 'WORKFLOW' | 'CLASSIFIER';
  modelRef: string;
  enabled: boolean;
  allowedTools: string[];
  channels: string[];
  recentRunCount: number;
  updatedAt: string;
}

interface RunRow {
  id: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'ABORTED' | 'AWAITING_HUMAN';
  triggerSource: string | null;
  errorMessage: string | null;
  tokensInput: number;
  tokensOutput: number;
  startedAt: string;
  finishedAt: string | null;
}

export default function AgentsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const router = useRouter();
  const [selected, setSelected] = useState<string | null>(null);

  const { data: projectData } = useQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const { data, loading } = useQuery<{ agents: AgentRow[] }>(AGENTS, {
    variables: { projectId },
    skip: !projectId,
    pollInterval: 30_000,
  });

  return (
    <div className="grid grid-cols-[1fr_400px] gap-4">
      <section className="space-y-4">
        <header className="flex items-end justify-between">
          <div>
            <h1 className="text-2xl font-semibold">AI agents</h1>
            <p className="text-sm text-(--color-fg-muted)">
              First-class agents — invoked via API, channel triggers, or workflows.
            </p>
          </div>
          <Button asChild>
            <Link href={`/${tenant}/${project}/agents/new`}>New agent</Link>
          </Button>
        </header>

        {loading ? (
          <p className="text-sm text-(--color-fg-muted)">Loading agents…</p>
        ) : (data?.agents ?? []).length === 0 ? (
          <div className="rounded-xl border border-dashed border-(--color-border) p-8 text-center">
            <Bot className="size-8 mx-auto text-(--color-fg-muted)" />
            <p className="mt-3 text-sm font-medium">No agents yet</p>
            <p className="text-xs text-(--color-fg-muted) max-w-sm mx-auto">
              Create an agent via the API (POST /v1/agents) or the upcoming visual editor. Agents
              get a system prompt, an allowed-tool list, and bind to channels.
            </p>
          </div>
        ) : (
          <div className="grid gap-3">
            {data!.agents.map((a) => (
              <article
                key={a.id}
                className={cn(
                  'rounded-xl border p-4 cursor-pointer transition',
                  selected === a.id
                    ? 'border-(--color-brand-600) bg-(--color-bg-elevated)'
                    : 'border-(--color-border) bg-(--color-bg-elevated) hover:border-(--color-fg-muted)',
                )}
                onClick={() => setSelected(a.id)}
                onDoubleClick={() => {
                  router.push(`/${tenant}/${project}/agents/${a.id}`);
                }}
              >
                <div className="flex items-start gap-3">
                  <div className="size-10 rounded-lg bg-(--color-bg-muted) grid place-items-center shrink-0">
                    <Bot className="size-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="font-medium">{a.name}</p>
                      <code className="text-xs font-mono text-(--color-fg-muted) bg-(--color-bg-muted) px-1.5 py-0.5 rounded">
                        {a.slug}
                      </code>
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[10px] uppercase tracking-wider font-medium',
                          a.enabled
                            ? 'bg-(--color-success)/15 text-(--color-success)'
                            : 'bg-(--color-bg-muted) text-(--color-fg-muted)',
                        )}
                      >
                        {a.enabled ? 'enabled' : 'disabled'}
                      </span>
                    </div>
                    {a.description ? (
                      <p className="text-sm text-(--color-fg-muted) mt-0.5">{a.description}</p>
                    ) : null}
                    <div className="mt-2 flex items-center gap-3 text-xs text-(--color-fg-muted)">
                      <span className="inline-flex items-center gap-1">
                        <Cpu className="size-3.5" />
                        {a.modelRef}
                      </span>
                      <span>{a.kind.replaceAll('_', ' ').toLowerCase()}</span>
                      <span className="inline-flex items-center gap-1">
                        <MessageSquare className="size-3.5" />
                        {a.recentRunCount} runs / 24h
                      </span>
                    </div>
                    {a.allowedTools.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {a.allowedTools.map((t) => (
                          <span
                            key={t}
                            className="rounded-full bg-(--color-bg) border border-(--color-border) px-2 py-0.5 text-[11px] font-mono"
                          >
                            {t}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <Link
                    href={`/${tenant}/${project}/agents/${a.id}`}
                    onClick={(e) => e.stopPropagation()}
                    className="text-xs text-(--color-brand-600) hover:underline"
                  >
                    Edit
                  </Link>
                  <ChevronRight className="size-4 text-(--color-fg-muted)" />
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
            {selected ? 'Last 25 runs' : 'Select an agent to see runs'}
          </p>
        </header>
        <div className="overflow-y-auto flex-1">
          {selected ? <RunList agentId={selected} /> : null}
        </div>
      </aside>
    </div>
  );
}

function RunList({ agentId }: { agentId: string }) {
  const { data, loading } = useQuery<{ agentRuns: RunRow[] }>(AGENT_RUNS, {
    variables: { agentId },
    pollInterval: 5_000,
  });
  if (loading) return <p className="p-4 text-sm text-(--color-fg-muted)">Loading…</p>;
  const runs = data?.agentRuns ?? [];
  if (runs.length === 0) {
    return (
      <p className="p-4 text-sm text-(--color-fg-muted)">
        No runs yet. Invoke this agent via the API to see traces here.
      </p>
    );
  }
  return (
    <ul className="divide-y divide-(--color-border)">
      {runs.map((r) => (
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
            {r.triggerSource ?? 'api'} · in {r.tokensInput} / out {r.tokensOutput}
          </p>
          {r.errorMessage ? (
            <p className="text-xs text-(--color-danger) mt-1 truncate" title={r.errorMessage}>
              {r.errorMessage}
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

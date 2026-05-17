// Agent graph hooks — read + persist the LangGraph state-graph that
// drives an AI agent. Shape matches the Python ``StateGraph`` in
// services/ai-agents/app/agents/graph/state_graph.py: a directed graph
// with one entry point, plain or conditional edges, and END as terminal.

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export type AgentNodeKind = 'input_guard' | 'llm' | 'rag' | 'tool' | 'output_guard';

export interface AgentGraphNode {
  id: string;                       // stable, used in edges
  kind: AgentNodeKind;
  label?: string;                   // operator-friendly display label
  config?: Record<string, unknown>; // per-node args (model, retriever, etc.)
}

export interface AgentGraphEdge {
  source: string;
  // For unconditional edges: target is a single node id or "__end__".
  // For conditional edges from an LLM tool-choice router: target is a map
  // of router branch key → node id. We always set ``target`` for plain
  // edges and ``branches`` for routed ones, never both.
  target?: string;
  branches?: Record<string, string>;
}

export interface AgentGraph {
  entryPoint: string;
  nodes: AgentGraphNode[];
  edges: AgentGraphEdge[];
  updatedAt?: string;
}

interface Scope {
  tenantId: string;
  projectId: string;
  agentId: string;
}

const path = (s: Scope) =>
  `/v1/tenants/${s.tenantId}/projects/${s.projectId}/agents/${s.agentId}/graph`;

export function useAgentGraph(scope: Scope) {
  return useQuery<AgentGraph>({
    queryKey: ['agent-graph', scope.tenantId, scope.projectId, scope.agentId],
    enabled: Boolean(scope.tenantId && scope.projectId && scope.agentId),
    queryFn: () => api<AgentGraph>({ method: 'GET', path: path(scope) }),
  });
}

export function useSaveAgentGraph(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<AgentGraph, Error, AgentGraph>({
    mutationFn: (graph) =>
      api<AgentGraph>({
        method: 'PATCH',
        path: path(scope),
        body: graph,
        // The graph snapshot itself acts as the natural idempotency token:
        // hashing the JSON keeps repeat-save clicks idempotent without
        // also blocking a real "I changed something, save again."
        idempotencyKey: `agent-graph:${scope.agentId}:${graphFingerprint(graph)}`,
      }),
    onSuccess: (saved) =>
      qc.setQueryData(['agent-graph', scope.tenantId, scope.projectId, scope.agentId], saved),
  });
}

function graphFingerprint(g: AgentGraph): string {
  // Lightweight stable hash — sort nodes by id and edges by (source,target)
  // so insertion order doesn't bust the cache.
  const nodeBlob = [...g.nodes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((n) => `${n.id}:${n.kind}:${JSON.stringify(n.config ?? {})}`)
    .join('|');
  const edgeBlob = [...g.edges]
    .sort((a, b) =>
      `${a.source}>${a.target ?? ''}`.localeCompare(`${b.source}>${b.target ?? ''}`),
    )
    .map((e) => `${e.source}>${e.target ?? JSON.stringify(e.branches ?? {})}`)
    .join('|');
  return cheapHash(`${g.entryPoint}::${nodeBlob}::${edgeBlob}`);
}

function cheapHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
}

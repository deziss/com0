'use client';

// Agent graph canvas — visual editor for the LangGraph state graph.
//
// Wraps React Flow with the same conventions as the workflow editor
// (see workflows/[id]/page.tsx) so the look & feel matches. Five node
// kinds, one entry point, ``__end__`` is a virtual terminal that's
// never persisted as a real node (just an edge target).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Plus, Save, Trash2 } from 'lucide-react';
import {
  Background,
  Controls,
  MiniMap,
  Position,
  ReactFlow,
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  Handle,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  AgentGraph,
  AgentGraphEdge,
  AgentGraphNode,
  AgentNodeKind,
  useAgentGraph,
  useSaveAgentGraph,
} from '@/lib/hooks/use-agent-graph';

interface Props {
  tenantId: string;
  projectId: string;
  agentId: string;
  className?: string;
}

interface FlowData extends Record<string, unknown> {
  kind: AgentNodeKind;
  label?: string;
  isEntry?: boolean;
}

const KIND_TONE: Record<AgentNodeKind, string> = {
  input_guard: 'text-amber-500',
  output_guard: 'text-amber-500',
  llm: 'text-violet-500',
  rag: 'text-emerald-500',
  tool: 'text-sky-500',
};

const KIND_LABEL: Record<AgentNodeKind, string> = {
  input_guard: 'Input guardrail',
  output_guard: 'Output guardrail',
  llm: 'LLM',
  rag: 'RAG retrieval',
  tool: 'Tool call',
};

function GraphNode({ id, data, selected }: NodeProps) {
  const d = data as FlowData;
  return (
    <div
      className={cn(
        'rounded-lg border bg-(--color-bg-elevated) min-w-[200px] shadow-sm transition',
        selected
          ? 'border-(--color-brand-600) ring-2 ring-(--color-brand-600)/30'
          : 'border-(--color-border)',
      )}
    >
      <Handle type="target" position={Position.Left} className="!bg-(--color-fg-muted)" />
      <div className="px-3 py-2 border-b border-(--color-border) flex items-center gap-2">
        <span className={cn('size-1.5 rounded-full bg-current', KIND_TONE[d.kind])} />
        <p className="text-sm font-medium">{KIND_LABEL[d.kind]}</p>
        {d.isEntry ? (
          <span className="ml-auto text-[10px] uppercase tracking-wider text-(--color-brand-600)">
            entry
          </span>
        ) : null}
      </div>
      <div className="px-3 py-2 text-xs text-(--color-fg-muted) min-h-[28px] font-mono">
        {d.label ?? <span className="opacity-50">{id}</span>}
      </div>
      <Handle type="source" position={Position.Right} className="!bg-(--color-brand-600)" />
    </div>
  );
}

const NODE_TYPES = { agentNode: GraphNode };

export function AgentGraphCanvas({ tenantId, projectId, agentId, className }: Props) {
  const scope = { tenantId, projectId, agentId };
  const { data, isLoading } = useAgentGraph(scope);
  const save = useSaveAgentGraph(scope);

  const [nodes, setNodes] = useState<Node<FlowData>[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [entry, setEntry] = useState<string | null>(null);

  // Hydrate from server.
  useEffect(() => {
    if (!data) return;
    const idIndex = new Map(data.nodes.map((n, i) => [n.id, i]));
    setNodes(
      data.nodes.map((n, i) => ({
        id: n.id,
        type: 'agentNode',
        position: { x: i * 240, y: (i % 2) * 140 },
        data: { kind: n.kind, label: n.label, isEntry: n.id === data.entryPoint },
      })),
    );
    const eList: Edge[] = [];
    for (const e of data.edges) {
      if (e.target) {
        eList.push({ id: `${e.source}->${e.target}`, source: e.source, target: e.target });
      } else if (e.branches) {
        for (const [key, target] of Object.entries(e.branches)) {
          eList.push({
            id: `${e.source}->${target}:${key}`,
            source: e.source,
            target,
            label: key,
          });
        }
      }
    }
    setEdges(eList);
    setEntry(data.entryPoint);
    void idIndex;
  }, [data]);

  const onNodesChange = useCallback(
    (c: NodeChange[]) => setNodes((ns) => applyNodeChanges(c, ns) as Node<FlowData>[]),
    [],
  );
  const onEdgesChange = useCallback(
    (c: EdgeChange[]) => setEdges((es) => applyEdgeChanges(c, es)),
    [],
  );
  const onConnect = useCallback(
    (c: Connection) =>
      setEdges((es) =>
        addEdge({ ...c, id: `${c.source}->${c.target}:${c.sourceHandle ?? 'd'}` }, es),
      ),
    [],
  );

  const addNode = (kind: AgentNodeKind) => {
    const id = `${kind}_${Math.random().toString(36).slice(2, 7)}`;
    setNodes((ns) => [
      ...ns,
      {
        id,
        type: 'agentNode',
        position: { x: 80 + ns.length * 60, y: 60 + (ns.length % 3) * 60 },
        data: { kind, label: undefined, isEntry: ns.length === 0 && !entry },
      },
    ]);
    if (!entry) setEntry(id);
  };

  const makeEntry = (id: string) => {
    setEntry(id);
    setNodes((ns) => ns.map((n) => ({ ...n, data: { ...n.data, isEntry: n.id === id } })));
  };

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = useMemo(() => nodes.find((n) => n.id === selectedId) ?? null, [nodes, selectedId]);

  const renameSelected = (label: string) => {
    if (!selectedId) return;
    setNodes((ns) =>
      ns.map((n) => (n.id === selectedId ? { ...n, data: { ...n.data, label } } : n)),
    );
  };

  const deleteSelected = () => {
    if (!selectedId) return;
    setNodes((ns) => ns.filter((n) => n.id !== selectedId));
    setEdges((es) => es.filter((e) => e.source !== selectedId && e.target !== selectedId));
    if (entry === selectedId) setEntry(null);
    setSelectedId(null);
  };

  const flowToGraph = useMemo<AgentGraph>(() => {
    const outNodes: AgentGraphNode[] = nodes.map((n) => ({
      id: n.id,
      kind: n.data.kind,
      label: n.data.label,
    }));
    // Group edges by source to detect branching.
    const bySource = new Map<string, Edge[]>();
    for (const e of edges) {
      const arr = bySource.get(e.source) ?? [];
      arr.push(e);
      bySource.set(e.source, arr);
    }
    const outEdges: AgentGraphEdge[] = [];
    for (const [source, group] of bySource) {
      if (group.length === 1) {
        outEdges.push({ source, target: group[0].target ?? '__end__' });
      } else {
        // Multiple outgoing edges = branching node. Use the edge label as
        // the branch key, falling back to the index so duplicates don't
        // silently overwrite each other before the PATCH hits the API.
        const branches: Record<string, string> = {};
        group.forEach((e, i) => {
          const raw = String(e.label ?? '').trim();
          let key = raw || `branch_${i}`;
          if (branches[key]) key = `${key}_${i}`;
          branches[key] = e.target ?? '__end__';
        });
        outEdges.push({ source, branches });
      }
    }
    return { entryPoint: entry ?? '', nodes: outNodes, edges: outEdges };
  }, [nodes, edges, entry]);

  // Mirror the control-plane validation (services/control-plane/.../agent-management.controller.ts:saveGraph)
  // client-side so the Save button can disable itself with a useful explanation
  // instead of round-tripping a 400.
  const issues = useMemo<string[]>(() => {
    const out: string[] = [];
    if (flowToGraph.nodes.length === 0) {
      out.push('Add at least one node.');
      return out;
    }
    const ids = new Set(flowToGraph.nodes.map((n) => n.id));
    if (!flowToGraph.entryPoint) out.push('Pick an entry node (double-click).');
    else if (!ids.has(flowToGraph.entryPoint))
      out.push('Entry node is no longer in the graph.');
    for (const e of flowToGraph.edges) {
      if (e.target && e.target !== '__end__' && !ids.has(e.target))
        out.push(`Edge from ${e.source} points at unknown node ${e.target}.`);
      for (const t of Object.values(e.branches ?? {})) {
        if (t !== '__end__' && !ids.has(t))
          out.push(`Branch from ${e.source} points at unknown node ${t}.`);
      }
    }
    // Every non-entry node should be reachable from the entry point — otherwise
    // the runtime will compile fine but the dead node will never fire.
    if (flowToGraph.entryPoint && ids.has(flowToGraph.entryPoint)) {
      const reachable = new Set<string>([flowToGraph.entryPoint]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const e of flowToGraph.edges) {
          if (!reachable.has(e.source)) continue;
          const targets: string[] = e.target
            ? [e.target]
            : Object.values(e.branches ?? {});
          for (const t of targets) {
            if (t !== '__end__' && !reachable.has(t)) {
              reachable.add(t);
              grew = true;
            }
          }
        }
      }
      for (const id of ids) {
        if (!reachable.has(id)) out.push(`Node ${id} is unreachable from the entry point.`);
      }
    }
    return out;
  }, [flowToGraph]);

  const onSave = () => {
    if (issues.length > 0) {
      toast.error(issues[0]);
      return;
    }
    save.mutate(flowToGraph, {
      onSuccess: () => toast.success('Graph saved'),
      onError: (err) => toast.error(`Save failed: ${err.message}`),
    });
  };

  return (
    <div className={cn('flex h-[600px] gap-3', className)}>
      <aside className="w-44 shrink-0 space-y-2 rounded-lg border border-(--color-border) bg-(--color-bg-elevated) p-2">
        <p className="px-1 text-xs uppercase tracking-wider text-(--color-fg-muted)">Add node</p>
        {(['input_guard', 'llm', 'rag', 'tool', 'output_guard'] as const).map((k) => (
          <Button
            key={k}
            variant="outline"
            size="sm"
            className="w-full justify-start"
            onClick={() => addNode(k)}
          >
            <Plus className="size-3" />
            <span className="font-mono text-xs">{k}</span>
          </Button>
        ))}
        <div className="pt-2">
          <Button
            size="sm"
            className="w-full"
            disabled={save.isPending || issues.length > 0}
            onClick={onSave}
          >
            <Save className="mr-1 size-3.5" />
            {save.isPending ? 'Saving…' : 'Save graph'}
          </Button>
        </div>
        {issues.length > 0 ? (
          <ul className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-[11px] text-amber-700 dark:text-amber-300">
            {issues.slice(0, 4).map((m, i) => (
              <li key={i} className="flex items-start gap-1">
                <AlertTriangle className="size-3 shrink-0 translate-y-px" aria-hidden />
                <span>{m}</span>
              </li>
            ))}
            {issues.length > 4 ? (
              <li className="pl-4 opacity-70">…{issues.length - 4} more</li>
            ) : null}
          </ul>
        ) : null}
        {selected ? (
          <div className="space-y-2 rounded-md border border-(--color-border) bg-(--color-bg) p-2">
            <p className="px-1 text-xs uppercase tracking-wider text-(--color-fg-muted)">
              Selected
            </p>
            <p className="font-mono text-[11px] text-(--color-fg-muted) break-all">
              {selected.id}
            </p>
            <label className="block space-y-1">
              <span className="text-[11px] text-(--color-fg-muted)">Label</span>
              <input
                type="text"
                value={selected.data.label ?? ''}
                onChange={(e) => renameSelected(e.target.value)}
                placeholder={selected.id}
                className="block w-full rounded-md border border-(--color-border) bg-(--color-bg-elevated) px-2 py-1 text-xs"
              />
            </label>
            <Button
              size="sm"
              variant="outline"
              className="w-full text-destructive"
              onClick={deleteSelected}
            >
              <Trash2 className="mr-1 size-3" /> Delete node
            </Button>
          </div>
        ) : null}
        {isLoading ? (
          <p className="text-xs text-(--color-fg-muted)">loading…</p>
        ) : null}
      </aside>

      <div className="min-w-0 flex-1 rounded-lg border border-(--color-border)">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeDoubleClick={(_, n) => makeEntry(n.id)}
          onNodeClick={(_, n) => setSelectedId(n.id)}
          onPaneClick={() => setSelectedId(null)}
          nodeTypes={NODE_TYPES}
          fitView
        >
          <Background />
          <Controls />
          <MiniMap pannable zoomable className="!bg-(--color-bg-elevated)" />
        </ReactFlow>
      </div>
    </div>
  );
}

'use client';

// Visual workflow editor.
//
// Two-way bind: every change on the canvas (add node, drag, connect, edit
// args) updates `nodes`/`edges` state, which we serialise back to the JSON
// DSL on save. Loading: fetch workflow, hydrate into React Flow shape.
//
// We deliberately don't auto-save — workflow edits are versioned (every
// save creates a new immutable AgentVersion) so an undisciplined save loop
// would create row spam.

import { use, useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Plus, Save, PlayCircle } from 'lucide-react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { WfNode } from '@/components/workflow/wf-node';
import { Inspector } from '@/components/workflow/inspector';
import { dslToFlow, flowToDsl, type FlowEdge, type FlowNode, type WorkflowDSL } from '@/components/workflow/dsl';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

interface WorkflowVersion {
  id: string;
  version: number;
  dslJson: WorkflowDSL;
}
interface Workflow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  activeVersionId: string | null;
  versions: WorkflowVersion[];
}

const NODE_TYPES = { wfNode: WfNode };

const STARTER_DSL: WorkflowDSL = {
  start: 'start',
  nodes: [
    { id: 'start', kind: 'lookup_contact', args: { email: '{{input.email}}' }, next: 'send' },
    { id: 'send', kind: 'send_message', args: { channel: 'EMAIL', to: '{{input.email}}' }, next: 'end' },
    { id: 'end', kind: 'end' },
  ],
};

export default function WorkflowEditorPage({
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

  const wf = useQuery<Workflow>({
    queryKey: ['workflow', tenant, projectId, id],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<Workflow>({
        method: 'GET',
        path: `/v1/tenants/${tenant}/projects/${projectId}/workflows/${id}`,
      }),
  });

  const active = useMemo<WorkflowDSL>(() => {
    if (!wf.data) return STARTER_DSL;
    const v =
      wf.data.versions.find((x) => x.id === wf.data?.activeVersionId)
      ?? wf.data.versions[0];
    return (v?.dslJson as WorkflowDSL) ?? STARTER_DSL;
  }, [wf.data]);

  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [edges, setEdges] = useState<FlowEdge[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [name, setName] = useState('');

  useEffect(() => {
    if (!wf.data) return;
    setName(wf.data.name);
    const flow = dslToFlow(active);
    setNodes(flow.nodes);
    setEdges(flow.edges);
  }, [wf.data, active]);

  const onNodesChange = useCallback(
    (changes: NodeChange[]) => setNodes((ns) => applyNodeChanges(changes, ns) as FlowNode[]),
    [],
  );
  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => setEdges((es) => applyEdgeChanges(changes, es)),
    [],
  );
  const onConnect = useCallback(
    (c: Connection) => setEdges((es) => addEdge({ ...c, id: `e:${c.source}->${c.target}:${c.sourceHandle ?? 'd'}` }, es)),
    [],
  );

  const selected = nodes.find((n) => n.id === selectedId) ?? null;

  function patchNode(updater: (n: FlowNode) => FlowNode) {
    if (!selected) return;
    setNodes((ns) => ns.map((n) => (n.id === selected.id ? updater(n) : n)));
  }
  function deleteSelected() {
    if (!selected) return;
    setEdges((es) => es.filter((e) => e.source !== selected.id && e.target !== selected.id));
    setNodes((ns) => ns.filter((n) => n.id !== selected.id));
    setSelectedId(null);
  }
  function makeStart() {
    if (!selected) return;
    setNodes((ns) =>
      ns.map((n) => ({ ...n, data: { ...n.data, isStart: n.id === selected.id } })),
    );
  }
  function addNode(kind: string) {
    const id = `${kind}_${Math.random().toString(36).slice(2, 8)}`;
    setNodes((ns) => [
      ...ns,
      {
        id,
        type: 'wfNode',
        position: { x: 80 + ns.length * 24, y: 80 + ns.length * 24 },
        data: { kind, args: {} },
      },
    ]);
    setSelectedId(id);
  }

  const save = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api<Workflow>({
        method: 'PATCH',
        path: `/v1/tenants/${tenant}/projects/${projectId}/workflows/${id}`,
        body: {
          name,
          dsl: flowToDsl(nodes, edges),
          activate: true,
        },
      });
    },
    onSuccess: () => {
      toast.success('Workflow saved');
      qc.invalidateQueries({ queryKey: ['workflow', tenant, projectId, id] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const publish = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api({
        method: 'PATCH',
        path: `/v1/tenants/${tenant}/projects/${projectId}/workflows/${id}`,
        body: { status: 'PUBLISHED' },
      });
    },
    onSuccess: () => {
      toast.success('Workflow published');
      qc.invalidateQueries({ queryKey: ['workflow', tenant, projectId, id] });
    },
  });

  const trigger = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/workflows/${id}/trigger`,
        body: { input: { source: 'editor-test' }, triggerSource: 'editor-test' },
      });
    },
    onSuccess: () => toast.success('Test run started'),
  });

  if (wf.isLoading) {
    return <p className="text-sm text-(--color-fg-muted)">Loading…</p>;
  }
  if (!wf.data) return null;

  return (
    <div className="flex flex-col h-[calc(100vh-3rem)] -m-2">
      <header className="flex items-center justify-between gap-3 px-3 py-2 border-b border-(--color-border)">
        <div className="flex items-center gap-3 min-w-0">
          <div>
            <Label htmlFor="wname" hint="Name">Name</Label>
            <Input id="wname" value={name} onChange={(e) => setName(e.target.value)} className="h-9 max-w-sm" />
          </div>
          <span className="text-xs uppercase tracking-wider rounded-full px-2 py-0.5 bg-(--color-bg-muted)">
            {wf.data.status}
          </span>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => trigger.mutate()} disabled={wf.data.status !== 'PUBLISHED'}>
            <PlayCircle className="size-4" />
            Test run
          </Button>
          {wf.data.status !== 'PUBLISHED' ? (
            <Button variant="outline" onClick={() => publish.mutate()}>
              Publish
            </Button>
          ) : null}
          <Button onClick={() => save.mutate()} disabled={save.isPending}>
            <Save className="size-4" />
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </header>

      <div className="flex flex-1 min-h-0">
        <aside className="w-44 border-r border-(--color-border) p-3 space-y-2">
          <p className="text-[11px] uppercase tracking-wider text-(--color-fg-muted)">Add node</p>
          {(
            ['send_message', 'http_call', 'lookup_contact', 'wait', 'branch', 'ai_agent', 'end'] as const
          ).map((k) => (
            <Button key={k} variant="outline" size="sm" className="w-full justify-start" onClick={() => addNode(k)}>
              <Plus className="size-3" />
              <span className="font-mono text-xs">{k}</span>
            </Button>
          ))}
        </aside>

        <div className="flex-1 min-w-0">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeClick={(_, node) => setSelectedId(node.id)}
            onPaneClick={() => setSelectedId(null)}
            nodeTypes={NODE_TYPES}
            fitView
          >
            <Background />
            <Controls />
            <MiniMap pannable zoomable className="!bg-(--color-bg-elevated)" />
          </ReactFlow>
        </div>

        <aside className="w-[360px] border-l border-(--color-border) overflow-y-auto">
          <Inspector
            node={selected}
            onPatch={patchNode}
            onDelete={deleteSelected}
            onMakeStart={makeStart}
          />
        </aside>
      </div>
    </div>
  );
}

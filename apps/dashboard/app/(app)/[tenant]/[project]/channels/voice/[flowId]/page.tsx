'use client';

// Voice IVR visual editor.
//
// IVR flows live as templates of channel=VOICE. We hydrate the active
// version's `variantsJson.VOICE.flow` (the IVR JSON DSL) into a top-to-
// bottom React Flow canvas. Save creates a new immutable TemplateVersion
// and activates it — same model as the Templates editor.
//
// We deliberately use a separate top-to-bottom layout from the Workflows
// editor: voice flows are linear by nature (the dispatcher's TwiML compiler
// walks `steps` in order), and visualising them as a vertical script reads
// closer to how IVR designers think than a free DAG.

import { use, useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Plus, Save } from 'lucide-react';
import {
  ReactFlow,
  Background,
  Controls,
  applyEdgeChanges,
  applyNodeChanges,
  type EdgeChange,
  type NodeChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Button } from '@/components/ui/button';
import { IVRNode } from '@/components/ivr/ivr-node';
import { Inspector } from '@/components/ivr/inspector';
import {
  flowToNodes,
  nodesToFlow,
  type IVRFlow,
  type IVRFlowEdge,
  type IVRNode as IVRNodeType,
} from '@/components/ivr/dsl';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

interface TemplateVersion {
  id: string;
  version: number;
  variantsJson: Record<string, unknown>;
}

interface MessageTemplate {
  id: string;
  slug: string;
  name: string;
  activeVersionId: string | null;
  versions: TemplateVersion[];
}

const NODE_TYPES = { ivrNode: IVRNode };

const STARTER_FLOW: IVRFlow = {
  steps: [
    { kind: 'say', args: { text: 'Welcome to support. Press 1 for sales, 2 for billing.' } },
    {
      kind: 'gather',
      args: { input: 'dtmf', numDigits: '1', action: 'https://your-app.com/ivr/menu1' },
      prompt: [{ kind: 'say', args: { text: 'Choose an option.' } }],
    },
    { kind: 'hangup' },
  ],
};

export default function IVREditorPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string; flowId: string }>;
}) {
  const { tenant, project, flowId } = use(params);
  const qc = useQueryClient();

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  // The flowId param is a MessageTemplate id whose channel is VOICE.
  const tpl = useQuery<MessageTemplate>({
    queryKey: ['ivr-template', tenant, projectId, flowId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<MessageTemplate>({
        method: 'GET',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates/${flowId}`,
      }),
  });

  const initialFlow = useMemo<IVRFlow>(() => {
    if (!tpl.data) return STARTER_FLOW;
    const v =
      tpl.data.versions.find((x) => x.id === tpl.data?.activeVersionId)
      ?? tpl.data.versions[0];
    const variants = (v?.variantsJson ?? {}) as Record<string, unknown>;
    const voice = variants.VOICE as Record<string, unknown> | undefined;
    const flow = voice?.flow as IVRFlow | undefined;
    return flow && Array.isArray(flow.steps) ? flow : STARTER_FLOW;
  }, [tpl.data]);

  const [nodes, setNodes] = useState<IVRNodeType[]>([]);
  const [edges, setEdges] = useState<IVRFlowEdge[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (!tpl.data) return;
    const built = flowToNodes(initialFlow);
    setNodes(built.nodes);
    setEdges(built.edges);
  }, [tpl.data, initialFlow]);

  const onNodesChange = useCallback(
    (changes: NodeChange[]) => setNodes((ns) => applyNodeChanges(changes, ns) as IVRNodeType[]),
    [],
  );
  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => setEdges((es) => applyEdgeChanges(changes, es)),
    [],
  );

  const selected = nodes.find((n) => n.id === selectedId) ?? null;

  function patchNode(updater: (n: IVRNodeType) => IVRNodeType) {
    if (!selected) return;
    setNodes((ns) => ns.map((n) => (n.id === selected.id ? updater(n) : n)));
  }
  function deleteSelected() {
    if (!selected) return;
    setNodes((ns) => ns.filter((n) => n.id !== selected.id));
    setEdges((es) => es.filter((e) => e.source !== selected.id && e.target !== selected.id));
    setSelectedId(null);
  }
  function addStep(kind: string) {
    const id = `s${nodes.length}_${Math.random().toString(36).slice(2, 6)}`;
    const lastY = nodes.length ? Math.max(...nodes.map((n) => n.position.y)) + 110 : 60;
    const newNode: IVRNodeType = {
      id,
      type: 'ivrNode',
      position: { x: 80, y: lastY },
      data: { kind, args: {}, index: nodes.length },
    };
    setNodes((ns) => [...ns, newNode]);
    // Auto-connect from the previous step's bottom handle.
    const prev = nodes[nodes.length - 1];
    if (prev) {
      setEdges((es) => [...es, { id: `e${prev.id}-${id}`, source: prev.id, target: id }]);
    }
    setSelectedId(id);
  }

  const save = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api<TemplateVersion>({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates/${flowId}/versions`,
        body: {
          variants: { VOICE: { flow: nodesToFlow(nodes) } },
          activate: true,
        },
      });
    },
    onSuccess: () => {
      toast.success('IVR flow saved + activated');
      qc.invalidateQueries({ queryKey: ['ivr-template', tenant, projectId, flowId] });
    },
    onError: (err) =>
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  if (tpl.isLoading || !tpl.data) {
    return <p className="text-sm text-(--color-fg-muted)">Loading…</p>;
  }

  return (
    <div className="flex flex-col h-[calc(100vh-3rem)] -m-2">
      <header className="flex items-center justify-between gap-3 px-3 py-2 border-b border-(--color-border)">
        <div>
          <p className="text-xs uppercase tracking-wider text-(--color-fg-muted)">IVR flow</p>
          <p className="text-base font-semibold">{tpl.data.name}</p>
        </div>
        <Button onClick={() => save.mutate()} disabled={save.isPending}>
          <Save className="size-4" />
          {save.isPending ? 'Saving…' : 'Save flow'}
        </Button>
      </header>

      <div className="flex flex-1 min-h-0">
        <aside className="w-44 border-r border-(--color-border) p-3 space-y-2 overflow-y-auto">
          <p className="text-[11px] uppercase tracking-wider text-(--color-fg-muted)">Add step</p>
          {(
            ['say', 'gather', 'dial', 'transfer', 'record', 'redirect', 'ai_agent', 'pause', 'hangup'] as const
          ).map((k) => (
            <Button key={k} variant="outline" size="sm" className="w-full justify-start" onClick={() => addStep(k)}>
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
            onNodeClick={(_, node) => setSelectedId(node.id)}
            onPaneClick={() => setSelectedId(null)}
            nodeTypes={NODE_TYPES}
            fitView
            // No connecting in IVR: order is positional. Edges auto-link
            // top-to-bottom; users reorder by dragging nodes up/down.
            nodesDraggable
          >
            <Background />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>

        <aside className="w-[360px] border-l border-(--color-border) overflow-y-auto">
          <Inspector node={selected} onPatch={patchNode} onDelete={deleteSelected} />
        </aside>
      </div>
    </div>
  );
}

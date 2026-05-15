// Two-way conversion between the workflow JSON DSL the runtime executes and
// the React Flow node/edge shape the canvas renders.
//
// DSL shape (matches workflow-runtime/internal/worker):
//
//   { start: "lookup",
//     nodes: [
//       { id: "lookup", kind: "lookup_contact", args: {...}, next: "send" },
//       { id: "send",   kind: "send_message",  args: {...}, next: "end" },
//       { id: "end",    kind: "end" }
//     ] }
//
// React Flow shape:
//
//   nodes:  [{ id, type, position: {x,y}, data: { kind, args, isStart } }, ...]
//   edges:  [{ id: "e:from->to", source, target, label?, sourceHandle? }, ...]
//
// Branch nodes carry two outputs (true / false) — we render those as
// separate sourceHandles + edges.

import type { Edge, Node } from '@xyflow/react';

export interface WorkflowNode {
  id: string;
  kind: string;
  args?: Record<string, unknown>;
  next?: string;
  nextTrue?: string;
  nextFalse?: string;
}

export interface WorkflowDSL {
  start: string;
  nodes: WorkflowNode[];
}

export interface FlowNodeData {
  kind: string;
  args?: Record<string, unknown>;
  isStart?: boolean;
  [key: string]: unknown;
}

export type FlowNode = Node<FlowNodeData>;
export type FlowEdge = Edge;

const DEFAULT_GAP = { x: 280, y: 120 };

/**
 * Build a React Flow graph from the JSON DSL. We auto-layout with a simple
 * left-to-right walk: BFS from `start`, place each node at column = depth,
 * row = sibling index. Real layout (dagre, elkjs) lands when graphs get
 * dense enough that the heuristic looks bad.
 */
export function dslToFlow(dsl: WorkflowDSL): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const seen = new Map<string, number>();
  const queue: Array<{ id: string; depth: number }> = [];
  if (dsl.start) queue.push({ id: dsl.start, depth: 0 });

  const byId = new Map(dsl.nodes.map((n) => [n.id, n]));
  const rowsByDepth = new Map<number, number>();

  while (queue.length > 0) {
    const { id, depth } = queue.shift()!;
    if (seen.has(id)) continue;
    const node = byId.get(id);
    if (!node) continue;
    const row = rowsByDepth.get(depth) ?? 0;
    rowsByDepth.set(depth, row + 1);
    seen.set(id, depth);

    nodes.push({
      id: node.id,
      type: 'wfNode',
      position: { x: depth * DEFAULT_GAP.x, y: row * DEFAULT_GAP.y },
      data: {
        kind: node.kind,
        args: node.args ?? {},
        isStart: node.id === dsl.start,
      },
    });

    if (node.kind === 'branch') {
      if (node.nextTrue) {
        edges.push({
          id: `e:${node.id}->${node.nextTrue}:t`,
          source: node.id,
          target: node.nextTrue,
          sourceHandle: 'true',
          label: 'yes',
        });
        queue.push({ id: node.nextTrue, depth: depth + 1 });
      }
      if (node.nextFalse) {
        edges.push({
          id: `e:${node.id}->${node.nextFalse}:f`,
          source: node.id,
          target: node.nextFalse,
          sourceHandle: 'false',
          label: 'no',
        });
        queue.push({ id: node.nextFalse, depth: depth + 1 });
      }
    } else if (node.next) {
      edges.push({
        id: `e:${node.id}->${node.next}`,
        source: node.id,
        target: node.next,
      });
      queue.push({ id: node.next, depth: depth + 1 });
    }
  }

  // Orphan nodes (not reachable from start) — drop them at depth=0 so they're
  // visible and the user can wire them up.
  for (const n of dsl.nodes) {
    if (seen.has(n.id)) continue;
    const row = rowsByDepth.get(0) ?? 0;
    rowsByDepth.set(0, row + 1);
    nodes.push({
      id: n.id,
      type: 'wfNode',
      position: { x: -DEFAULT_GAP.x, y: row * DEFAULT_GAP.y },
      data: { kind: n.kind, args: n.args ?? {} },
    });
  }

  return { nodes, edges };
}

/**
 * Build the JSON DSL from the React Flow graph. We walk edges out of each
 * node and pick `next`, `nextTrue`, or `nextFalse` based on the source
 * handle. The first node by Y position is treated as the entry point if no
 * node is explicitly marked isStart.
 */
export function flowToDsl(nodes: FlowNode[], edges: FlowEdge[]): WorkflowDSL {
  const start = nodes.find((n) => n.data?.isStart)?.id
    ?? nodes.slice().sort((a, b) => a.position.y - b.position.y)[0]?.id
    ?? '';

  const out: WorkflowNode[] = nodes.map((n) => {
    const base: WorkflowNode = {
      id: n.id,
      kind: n.data.kind,
      args: n.data.args ?? {},
    };
    const outgoing = edges.filter((e) => e.source === n.id);
    if (n.data.kind === 'branch') {
      const yes = outgoing.find((e) => e.sourceHandle === 'true');
      const no = outgoing.find((e) => e.sourceHandle === 'false');
      if (yes) base.nextTrue = yes.target;
      if (no) base.nextFalse = no.target;
    } else {
      const e = outgoing[0];
      if (e) base.next = e.target;
    }
    return base;
  });

  return { start, nodes: out };
}

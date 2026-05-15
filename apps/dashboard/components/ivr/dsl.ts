// Two-way conversion between the IVR JSON DSL the voice dispatcher
// compiles to TwiML and the React Flow node/edge shape rendered on the
// canvas. The DSL itself lives at services/dispatcher-voice/internal/ivr.
//
// IVR DSL shape:
//
//   { steps: [
//       { kind: "say",     args: { text, voice?, language? } },
//       { kind: "gather",  args: { input, action, numDigits },
//                          prompt: [ { kind: "say", args: ... }, ... ] },
//       { kind: "dial",    args: { to, callerId? } },
//       { kind: "transfer",args: { to } },
//       { kind: "record",  args: { action, maxLength?, transcribe? } },
//       { kind: "redirect",args: { url } },
//       { kind: "ai_agent",args: { agentId, conversationId? } },
//       { kind: "pause",   args: { length? } },
//       { kind: "reject",  args: {} },
//       { kind: "hangup",  args: {} },
//     ] }
//
// Voice flows are linear top-to-bottom — the dispatcher's TwiML compiler
// walks `steps` in order. Gather is the only step with children (its prompt).
// We render that as a parent node with an inline list — visualising it on
// the canvas as nested nodes makes the layout fight readability.

import type { Edge, Node } from '@xyflow/react';

export interface IVRStep {
  kind: string;
  args?: Record<string, unknown>;
  prompt?: IVRStep[];
}

export interface IVRFlow {
  steps: IVRStep[];
}

export interface IVRNodeData {
  kind: string;
  args?: Record<string, unknown>;
  prompt?: IVRStep[];
  index: number;
  [key: string]: unknown;
}

export type IVRNode = Node<IVRNodeData>;
export type IVRFlowEdge = Edge;

const ROW_HEIGHT = 110;

export function flowToNodes(flow: IVRFlow): { nodes: IVRNode[]; edges: IVRFlowEdge[] } {
  const nodes: IVRNode[] = flow.steps.map((s, i) => ({
    id: `s${i}`,
    type: 'ivrNode',
    position: { x: 80, y: 60 + i * ROW_HEIGHT },
    data: { kind: s.kind, args: s.args ?? {}, prompt: s.prompt, index: i },
  }));
  const edges: IVRFlowEdge[] = nodes.slice(0, -1).map((n, i) => ({
    id: `e${i}`,
    source: n.id,
    target: nodes[i + 1]!.id,
  }));
  return { nodes, edges };
}

export function nodesToFlow(nodes: IVRNode[]): IVRFlow {
  // Sort by Y position so users can rearrange visually.
  const sorted = nodes.slice().sort((a, b) => a.position.y - b.position.y);
  return {
    steps: sorted.map((n) => {
      const step: IVRStep = { kind: n.data.kind, args: n.data.args ?? {} };
      if (n.data.prompt && n.data.prompt.length > 0) step.prompt = n.data.prompt;
      return step;
    }),
  };
}

'use client';

// Right-rail node inspector. Renders the args editor for the selected node
// — different fields per kind. Keeping the field schemas inline rather
// than driving them from a JSON schema avoids a roundtrip while we iterate
// on the supported kinds.

import { Input, Label, Textarea } from '@/components/ui/input';
import type { FlowNode } from './dsl';

const KIND_OPTIONS = [
  'send_message',
  'http_call',
  'lookup_contact',
  'wait',
  'branch',
  'ai_agent',
  'end',
] as const;

interface Props {
  node: FlowNode | null;
  onPatch: (updater: (n: FlowNode) => FlowNode) => void;
  onDelete: () => void;
  onMakeStart: () => void;
}

export function Inspector({ node, onPatch, onDelete, onMakeStart }: Props) {
  if (!node) {
    return (
      <p className="p-4 text-sm text-(--color-fg-muted)">
        Select a node to edit its arguments. Drag from the right edge of a node to connect.
      </p>
    );
  }
  const args = (node.data.args ?? {}) as Record<string, unknown>;
  const setArg = (k: string, v: unknown) =>
    onPatch((n) => ({ ...n, data: { ...n.data, args: { ...((n.data.args ?? {}) as object), [k]: v } } }));

  return (
    <div className="p-4 space-y-4">
      <div>
        <Label htmlFor="nid">Node id</Label>
        <Input id="nid" value={node.id} disabled />
      </div>
      <div>
        <Label htmlFor="nkind">Kind</Label>
        <select
          id="nkind"
          value={node.data.kind}
          onChange={(e) =>
            onPatch((n) => ({ ...n, data: { ...n.data, kind: e.target.value, args: {} } }))
          }
          className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
        >
          {KIND_OPTIONS.map((k) => (
            <option key={k} value={k}>{k}</option>
          ))}
        </select>
      </div>
      <KindArgs kind={node.data.kind} args={args} setArg={setArg} />
      <div className="flex items-center justify-between pt-2 border-t border-(--color-border)">
        <button
          type="button"
          onClick={onMakeStart}
          className="text-xs text-(--color-brand-600) hover:underline"
        >
          {node.data.isStart ? 'This is the start node' : 'Make start node'}
        </button>
        <button
          type="button"
          onClick={onDelete}
          className="text-xs text-(--color-danger) hover:underline"
        >
          Delete
        </button>
      </div>
    </div>
  );
}

function KindArgs({
  kind,
  args,
  setArg,
}: {
  kind: string;
  args: Record<string, unknown>;
  setArg: (k: string, v: unknown) => void;
}) {
  switch (kind) {
    case 'send_message':
      return (
        <>
          <div>
            <Label htmlFor="ch">Channel</Label>
            <select
              id="ch"
              value={String(args.channel ?? 'EMAIL')}
              onChange={(e) => setArg('channel', e.target.value)}
              className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
            >
              {['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'].map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <div>
            <Label htmlFor="to" hint="Use {{input.x}} or {{output.<nodeId>.x}} for substitution.">
              To
            </Label>
            <Input id="to" value={String(args.to ?? '')} onChange={(e) => setArg('to', e.target.value)} />
          </div>
          <div>
            <Label htmlFor="tpl" hint="Optional. Renders server-side at send.">
              Template ID
            </Label>
            <Input
              id="tpl"
              value={String(args.templateId ?? '')}
              onChange={(e) => setArg('templateId', e.target.value)}
            />
          </div>
        </>
      );
    case 'http_call':
      return (
        <>
          <div>
            <Label htmlFor="m">Method</Label>
            <select
              id="m"
              value={String(args.method ?? 'POST')}
              onChange={(e) => setArg('method', e.target.value)}
              className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
            >
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>
          <div>
            <Label htmlFor="url">URL</Label>
            <Input id="url" value={String(args.url ?? '')} onChange={(e) => setArg('url', e.target.value)} />
          </div>
        </>
      );
    case 'lookup_contact':
      return (
        <div>
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            value={String(args.email ?? '')}
            onChange={(e) => setArg('email', e.target.value)}
            placeholder="{{input.email}}"
          />
        </div>
      );
    case 'wait':
      return (
        <div>
          <Label htmlFor="secs">Seconds</Label>
          <Input
            id="secs"
            type="number"
            value={String(args.seconds ?? 30)}
            onChange={(e) => setArg('seconds', Number(e.target.value))}
          />
        </div>
      );
    case 'branch':
      return (
        <>
          <div>
            <Label
              htmlFor="cond"
              hint="Path into accumulated state, e.g. output.lookup.found"
            >
              Condition
            </Label>
            <Input
              id="cond"
              value={String(args.condition ?? '')}
              onChange={(e) => setArg('condition', e.target.value)}
            />
          </div>
          <p className="text-xs text-(--color-fg-muted)">
            Connect the green handle for "yes", red for "no".
          </p>
        </>
      );
    case 'ai_agent':
      return (
        <>
          <div>
            <Label htmlFor="aid">Agent ID</Label>
            <Input
              id="aid"
              value={String(args.agentId ?? '')}
              onChange={(e) => setArg('agentId', e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="ainput" hint="JSON. Available as `input` inside the agent prompt.">
              Input
            </Label>
            <Textarea
              id="ainput"
              rows={4}
              className="font-mono text-xs"
              value={JSON.stringify(args.input ?? {}, null, 2)}
              onChange={(e) => {
                try {
                  setArg('input', JSON.parse(e.target.value));
                } catch {
                  /* ignore until valid */
                }
              }}
            />
          </div>
        </>
      );
    case 'end':
      return <p className="text-xs text-(--color-fg-muted)">Terminates the run with state.output.</p>;
    default:
      return null;
  }
}

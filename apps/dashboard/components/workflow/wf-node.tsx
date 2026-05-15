'use client';

// Custom node renderer for the workflow canvas. Each node shows its kind +
// a one-line summary of its args. Connection handles depend on kind:
// branch nodes expose two source handles (yes / no); end nodes have only
// a target. The unselected/selected styling matches the rest of the UI.

import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import {
  Activity,
  Send,
  UserSearch,
  Globe,
  Clock,
  GitFork,
  Flag,
  Bot,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { FlowNodeData } from './dsl';

const ICONS: Record<string, typeof Activity> = {
  send_message: Send,
  http_call: Globe,
  lookup_contact: UserSearch,
  wait: Clock,
  branch: GitFork,
  end: Flag,
  ai_agent: Bot,
};

const KIND_LABELS: Record<string, string> = {
  send_message: 'Send message',
  http_call: 'HTTP call',
  lookup_contact: 'Lookup contact',
  wait: 'Wait',
  branch: 'Branch',
  end: 'End',
  ai_agent: 'AI agent',
};

function summarize(kind: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {};
  switch (kind) {
    case 'send_message': {
      const ch = String(a.channel ?? '?');
      const to = String(a.to ?? '');
      return `${ch}${to ? ` → ${to}` : ''}`;
    }
    case 'http_call':
      return `${String(a.method ?? 'POST')} ${String(a.url ?? '')}`;
    case 'lookup_contact':
      return `email = ${String(a.email ?? '')}`;
    case 'wait':
      return `${String(a.seconds ?? 0)}s`;
    case 'branch':
      return `if ${String(a.condition ?? '?')}`;
    case 'ai_agent':
      return String(a.agentId ?? '');
    default:
      return '';
  }
}

export const WfNode = memo(({ id, data, selected }: NodeProps) => {
  const d = data as FlowNodeData;
  const Icon = ICONS[d.kind] ?? Activity;
  const isBranch = d.kind === 'branch';
  const isEnd = d.kind === 'end';

  return (
    <div
      className={cn(
        'rounded-lg border bg-(--color-bg-elevated) min-w-[220px] shadow-sm transition',
        selected ? 'border-(--color-brand-600) ring-2 ring-(--color-brand-600)/30' : 'border-(--color-border)',
      )}
    >
      <Handle type="target" position={Position.Left} className="!bg-(--color-fg-muted)" />
      <div className="px-3 py-2 border-b border-(--color-border) flex items-center gap-2">
        <Icon className="size-4 text-(--color-fg-muted)" />
        <p className="text-sm font-medium">{KIND_LABELS[d.kind] ?? d.kind}</p>
        {d.isStart ? (
          <span className="ml-auto text-[10px] uppercase tracking-wider text-(--color-brand-600)">
            start
          </span>
        ) : null}
      </div>
      <div className="px-3 py-2 text-xs text-(--color-fg-muted) min-h-[32px] font-mono">
        {summarize(d.kind, d.args) || <span className="opacity-50">configure args…</span>}
      </div>
      <p className="px-3 pb-1.5 text-[10px] font-mono text-(--color-fg-muted)/60">{id}</p>

      {isBranch ? (
        <>
          <Handle
            id="true"
            type="source"
            position={Position.Right}
            style={{ top: '40%' }}
            className="!bg-(--color-success)"
          />
          <Handle
            id="false"
            type="source"
            position={Position.Right}
            style={{ top: '70%' }}
            className="!bg-(--color-danger)"
          />
        </>
      ) : isEnd ? null : (
        <Handle type="source" position={Position.Right} className="!bg-(--color-brand-600)" />
      )}
    </div>
  );
});
WfNode.displayName = 'WfNode';

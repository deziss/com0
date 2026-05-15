'use client';

import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import {
  Bot,
  Mic,
  Phone,
  PhoneForwarded,
  PhoneOff,
  Reply,
  PauseCircle,
  CornerDownRight,
  Keyboard,
  XCircle,
  Volume2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { IVRNodeData } from './dsl';

const ICONS: Record<string, typeof Volume2> = {
  say: Volume2,
  gather: Keyboard,
  dial: Phone,
  transfer: PhoneForwarded,
  record: Mic,
  redirect: CornerDownRight,
  ai_agent: Bot,
  pause: PauseCircle,
  reject: XCircle,
  hangup: PhoneOff,
};

const KIND_LABELS: Record<string, string> = {
  say: 'Say',
  gather: 'Gather DTMF',
  dial: 'Dial',
  transfer: 'Transfer',
  record: 'Record',
  redirect: 'Redirect',
  ai_agent: 'AI agent',
  pause: 'Pause',
  reject: 'Reject',
  hangup: 'Hangup',
};

function summary(kind: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {};
  switch (kind) {
    case 'say':
      return String(a.text ?? '');
    case 'gather':
      return `${String(a.input ?? 'dtmf')} → ${String(a.action ?? '')}`;
    case 'dial':
    case 'transfer':
      return `to ${String(a.to ?? '')}`;
    case 'record':
      return `max ${String(a.maxLength ?? 120)}s${a.transcribe ? ' · transcribe' : ''}`;
    case 'redirect':
      return String(a.url ?? '');
    case 'ai_agent':
      return String(a.agentId ?? '');
    case 'pause':
      return `${String(a.length ?? 1)}s`;
    default:
      return '';
  }
}

export const IVRNode = memo(({ data, selected }: NodeProps) => {
  const d = data as IVRNodeData;
  const Icon = ICONS[d.kind] ?? Reply;
  const isReject = d.kind === 'reject' || d.kind === 'hangup';
  const isStart = d.index === 0;

  return (
    <div
      className={cn(
        'rounded-lg border bg-(--color-bg-elevated) min-w-[260px] shadow-sm transition',
        selected ? 'border-(--color-brand-600) ring-2 ring-(--color-brand-600)/30' : 'border-(--color-border)',
      )}
    >
      {!isStart ? <Handle type="target" position={Position.Top} className="!bg-(--color-fg-muted)" /> : null}
      <div className="px-3 py-2 border-b border-(--color-border) flex items-center gap-2">
        <Icon className="size-4 text-(--color-fg-muted)" />
        <p className="text-sm font-medium">{KIND_LABELS[d.kind] ?? d.kind}</p>
        {isStart ? (
          <span className="ml-auto text-[10px] uppercase tracking-wider text-(--color-brand-600)">
            start
          </span>
        ) : null}
      </div>
      <div className="px-3 py-2 text-xs text-(--color-fg-muted) min-h-[28px] font-mono">
        {summary(d.kind, d.args) || <span className="opacity-50">configure args…</span>}
      </div>
      {d.kind === 'gather' && d.prompt && d.prompt.length > 0 ? (
        <div className="px-3 pb-2 space-y-1">
          <p className="text-[10px] uppercase tracking-wider text-(--color-fg-muted)">Prompt</p>
          {d.prompt.map((p, i) => (
            <p key={i} className="text-[11px] text-(--color-fg-muted) truncate">
              <span className="font-mono">{p.kind}</span>{' '}
              {p.kind === 'say' ? String((p.args as Record<string, unknown> | undefined)?.text ?? '') : ''}
            </p>
          ))}
        </div>
      ) : null}
      {!isReject ? <Handle type="source" position={Position.Bottom} className="!bg-(--color-brand-600)" /> : null}
    </div>
  );
});
IVRNode.displayName = 'IVRNode';

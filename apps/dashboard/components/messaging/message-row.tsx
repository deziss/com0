import { cn } from '@/lib/utils';

export interface MessageSummary {
  id: string;
  channel: string;
  status: string;
  toIdentifier?: string | null;
  subject?: string | null;
  createdAt: string;
}

const STATUS_TONE: Record<string, string> = {
  DELIVERED: 'bg-(--color-success)/15 text-(--color-success)',
  SENT_TO_PROVIDER: 'bg-(--color-brand-500)/15 text-(--color-brand-700)',
  QUEUED: 'bg-(--color-bg-muted) text-(--color-fg-muted)',
  SCHEDULED: 'bg-(--color-bg-muted) text-(--color-fg-muted)',
  FAILED: 'bg-(--color-danger)/15 text-(--color-danger)',
  CANCELLED: 'bg-(--color-bg-muted) text-(--color-fg-muted)',
};

export function MessageRow({ message }: { message: MessageSummary }) {
  const tone = STATUS_TONE[message.status] ?? 'bg-(--color-bg-muted) text-(--color-fg-muted)';
  return (
    <div className="grid grid-cols-[auto_1fr_auto_auto] items-center gap-3 py-2 border-b border-(--color-border) last:border-b-0">
      <span className="font-mono text-xs text-(--color-fg-muted)">{message.channel}</span>
      <span className="truncate text-sm">
        {message.subject ?? message.toIdentifier ?? message.id}
      </span>
      <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', tone)}>
        {message.status}
      </span>
      <time className="text-xs text-(--color-fg-muted) tabular-nums">
        {new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
      </time>
    </div>
  );
}

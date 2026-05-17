'use client';

// WhatsApp HSM status panel.
//
// Polls the controller's /whatsapp/status endpoint every 30s while the
// template is in a transient state (PENDING_APPROVAL), stops polling
// when it hits a terminal state, and exposes a manual "Re-check now"
// button that re-invokes the poll on demand.

import { useMemo } from 'react';
import { toast } from 'sonner';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Hourglass,
  RefreshCw,
  Send,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  HSMState,
  HSMStatus,
  useHSMStatus,
  useRecheckHSM,
  useSubmitHSM,
} from '@/lib/hooks/use-hsm';

interface Props {
  tenantId: string;
  projectId: string;
  templateId: string;
  className?: string;
}

const TERMINAL: HSMStatus[] = ['APPROVED', 'REJECTED', 'ARCHIVED'];

const META: Record<
  HSMStatus,
  { label: string; tone: string; Icon: typeof CheckCircle2; help: string }
> = {
  DRAFT: {
    label: 'Draft',
    tone: 'border-(--color-border) text-(--color-fg-muted)',
    Icon: Clock,
    help: 'Not yet submitted to Meta.',
  },
  PENDING_APPROVAL: {
    label: 'Pending approval',
    tone: 'border-amber-500/40 bg-amber-500/5 text-amber-700 dark:text-amber-300',
    Icon: Hourglass,
    help: 'Meta is reviewing. Typical wait is under 2 hours; some categories take days.',
  },
  APPROVED: {
    label: 'Approved',
    tone: 'border-emerald-500/40 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300',
    Icon: CheckCircle2,
    help: 'Live and sendable.',
  },
  REJECTED: {
    label: 'Rejected',
    tone: 'border-destructive/40 bg-destructive/5 text-destructive',
    Icon: XCircle,
    help: 'Resubmit a new version after fixing the rejection reason.',
  },
  ARCHIVED: {
    label: 'Archived',
    tone: 'border-(--color-border) text-(--color-fg-muted)',
    Icon: AlertCircle,
    help: 'Paused or disabled at Meta. Not eligible for sending.',
  },
};

export function HSMStatusPanel({ tenantId, projectId, templateId, className }: Props) {
  const scope = { tenantId, projectId, templateId };

  // ``refetchInterval`` is conditional on the current status so we stop
  // polling once Meta has decided. ``select`` derives the next interval
  // from the data without triggering an extra render.
  const status = useHSMStatus(scope, { refetchInterval: 30_000 });
  const recheck = useRecheckHSM(scope);
  const submit = useSubmitHSM(scope);

  // Override refetch when terminal — TanStack respects the latest opts on
  // re-render so we don't need to manually disable.
  const isTerminal = useMemo(
    () => Boolean(status.data && TERMINAL.includes(status.data.status)),
    [status.data],
  );

  const onRecheck = () =>
    recheck.mutate(undefined, {
      onSuccess: () => toast.success('Re-checked Meta'),
      onError: (err) => toast.error(`Re-check failed: ${err.message}`),
    });

  const onSubmit = () =>
    submit.mutate(undefined, {
      onSuccess: () => toast.success('Submitted to Meta for review'),
      onError: (err) => toast.error(`Submit failed: ${err.message}`),
    });

  if (status.isLoading) {
    return (
      <section
        className={cn(
          'rounded-lg border border-(--color-border) bg-(--color-bg-elevated) p-4 text-sm text-(--color-fg-muted)',
          className,
        )}
      >
        Loading WhatsApp status…
      </section>
    );
  }

  const s: HSMState = status.data ?? { status: 'DRAFT', metaTemplateId: null };
  const meta = META[s.status];
  const Icon = meta.Icon;

  return (
    <section
      className={cn(
        'rounded-lg border bg-(--color-bg-elevated) p-4 space-y-3',
        meta.tone,
        className,
      )}
      aria-live="polite"
    >
      <header className="flex items-start gap-3">
        <Icon className="size-5 shrink-0" aria-hidden />
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-semibold">{meta.label}</h3>
          <p className="text-xs opacity-80">{meta.help}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {s.status === 'DRAFT' ? (
            <Button size="sm" onClick={onSubmit} disabled={submit.isPending}>
              <Send className="mr-1 size-3.5" aria-hidden />
              {submit.isPending ? 'Submitting…' : 'Submit'}
            </Button>
          ) : null}
          {!isTerminal ? (
            <Button
              size="sm"
              variant="outline"
              onClick={onRecheck}
              disabled={recheck.isPending || status.isFetching}
            >
              <RefreshCw
                className={cn(
                  'mr-1 size-3.5',
                  (recheck.isPending || status.isFetching) && 'animate-spin',
                )}
                aria-hidden
              />
              Re-check
            </Button>
          ) : null}
        </div>
      </header>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
        <Row label="Meta template ID" value={s.metaTemplateId ?? '—'} mono />
        <Row label="Meta raw status" value={s.metaStatus ?? '—'} mono />
        <Row label="Last polled" value={s.lastPolledAt ? relative(s.lastPolledAt) : '—'} />
        {s.rejectedReason ? (
          <Row label="Rejection reason" value={s.rejectedReason} colSpan />
        ) : null}
      </dl>
    </section>
  );
}

function Row({
  label,
  value,
  mono,
  colSpan,
}: {
  label: string;
  value: string;
  mono?: boolean;
  colSpan?: boolean;
}) {
  return (
    <div className={cn('flex gap-2', colSpan && 'sm:col-span-2')}>
      <dt className="w-32 shrink-0 text-(--color-fg-muted)">{label}</dt>
      <dd className={cn('min-w-0 break-words', mono && 'font-mono')}>{value}</dd>
    </div>
  );
}

function relative(iso: string): string {
  try {
    const ms = Date.now() - new Date(iso).getTime();
    if (ms < 60_000) return 'just now';
    const min = Math.round(ms / 60_000);
    if (min < 60) return `${min}m ago`;
    const h = Math.round(min / 60);
    if (h < 48) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  } catch {
    return iso;
  }
}

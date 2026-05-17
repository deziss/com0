'use client';

// Report card — one row in the eval history list. Shows pass/fail/flag
// counts as a stacked-bar plus the regression callout when delta is
// present.

import { ArrowRight, CheckCircle2, Flag, XCircle, Clock } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ReportSummary } from '@/lib/hooks/use-evals';

interface Props {
  report: ReportSummary;
  selected?: boolean;
  onSelect?: () => void;
}

export function ReportCard({ report, selected, onSelect }: Props) {
  const total = report.pass_count + report.fail_count + report.flag_count;
  const passRatePct = (report.pass_rate * 100).toFixed(1);
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'w-full rounded-md border bg-card p-3 text-left transition',
        'hover:border-foreground/30',
        selected ? 'border-primary ring-2 ring-primary/30' : 'border-border',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-xs text-muted-foreground">
            v{report.dataset_version} · {report.agent_fingerprint.slice(0, 8)}
          </p>
          <p className="text-sm font-medium">{passRatePct}% pass rate</p>
        </div>
        <div className="flex shrink-0 items-center gap-3 text-xs">
          <Counter Icon={CheckCircle2} tone="text-emerald-500" value={report.pass_count} label="pass" />
          <Counter Icon={XCircle} tone="text-destructive" value={report.fail_count} label="fail" />
          <Counter Icon={Flag} tone="text-amber-500" value={report.flag_count} label="flag" />
        </div>
      </div>

      <div
        className="mt-2 flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={`${passRatePct} percent pass rate`}
      >
        {report.pass_count > 0 ? (
          <div
            className="h-full bg-emerald-500"
            style={{ width: `${(report.pass_count / total) * 100}%` }}
          />
        ) : null}
        {report.fail_count > 0 ? (
          <div
            className="h-full bg-destructive"
            style={{ width: `${(report.fail_count / total) * 100}%` }}
          />
        ) : null}
        {report.flag_count > 0 ? (
          <div
            className="h-full bg-amber-500"
            style={{ width: `${(report.flag_count / total) * 100}%` }}
          />
        ) : null}
      </div>

      <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <Clock className="size-3" aria-hidden />
          {relative(report.generated_at)} · {report.triggered_by}
          {report.early_stopped ? ' · early-stopped' : ''}
        </span>
        <span className="flex items-center gap-0.5 group-hover:underline">
          details <ArrowRight className="size-3" aria-hidden />
        </span>
      </div>
    </button>
  );
}

function Counter({
  Icon,
  tone,
  value,
  label,
}: {
  Icon: typeof CheckCircle2;
  tone: string;
  value: number;
  label: string;
}) {
  return (
    <span className="flex items-center gap-1 font-mono">
      <Icon className={cn('size-3.5', tone)} aria-hidden />
      <span aria-label={`${value} ${label}`}>{value}</span>
    </span>
  );
}

function relative(iso: string): string {
  try {
    const ms = Date.now() - new Date(iso).getTime();
    if (ms < 60_000) return 'just now';
    const m = Math.round(ms / 60_000);
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    if (h < 48) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  } catch {
    return iso;
  }
}

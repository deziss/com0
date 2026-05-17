'use client';

// Report detail drawer — shows the per-case verdict list with reasons,
// plus the regression delta when this report has a baseline. Used on
// the agent's Eval tab; opens to the right of the report card list.

import { AlertTriangle, CheckCircle2, Flag, MinusCircle, PlusCircle, XCircle } from 'lucide-react';
import { useEvalReport, type CaseResult, type Verdict } from '@/lib/hooks/use-evals';
import { cn } from '@/lib/utils';

interface Props {
  tenantId: string;
  projectId: string;
  agentId: string;
  reportId: string | undefined;
}

export function ReportDetail({ tenantId, projectId, agentId, reportId }: Props) {
  const { data, isLoading, isError, error } = useEvalReport(
    { tenantId, projectId, agentId },
    reportId,
  );

  if (!reportId) {
    return (
      <aside className="rounded-lg border border-dashed border-border bg-muted/20 p-8 text-center text-sm text-muted-foreground">
        Select a report to see per-case verdicts.
      </aside>
    );
  }
  if (isLoading) {
    return (
      <aside className="rounded-lg border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading report…
      </aside>
    );
  }
  if (isError || !data) {
    return (
      <aside className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
        {(error as Error | undefined)?.message ?? 'report unavailable'}
      </aside>
    );
  }

  const { summary, report, delta } = data;

  return (
    <aside className="space-y-4 rounded-lg border border-border bg-card p-4">
      <header>
        <h3 className="text-sm font-semibold">Report v{summary.dataset_version}</h3>
        <p className="font-mono text-xs text-muted-foreground">
          agent {summary.agent_fingerprint.slice(0, 12)} · dataset {report.dataset_fingerprint}
        </p>
      </header>

      {delta ? <DeltaCallout delta={delta} /> : null}

      <ul className="divide-y divide-border rounded-md border border-border">
        {report.results.map((r) => (
          <CaseRow key={r.case_id} result={r} />
        ))}
      </ul>
    </aside>
  );
}

function DeltaCallout({
  delta,
}: {
  delta: {
    newly_failing: string[];
    newly_passing: string[];
    pass_rate_delta: number;
    new_flags: string[];
  };
}) {
  const regressed = delta.newly_failing.length > 0 || delta.pass_rate_delta < -0.01;
  return (
    <div
      className={cn(
        'rounded-md border p-3 text-xs',
        regressed
          ? 'border-destructive/40 bg-destructive/5 text-destructive'
          : delta.newly_passing.length
            ? 'border-emerald-500/40 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300'
            : 'border-border bg-muted/30 text-muted-foreground',
      )}
    >
      <div className="mb-1 flex items-center gap-1 font-medium">
        {regressed ? (
          <AlertTriangle className="size-3.5" aria-hidden />
        ) : (
          <CheckCircle2 className="size-3.5" aria-hidden />
        )}
        Diff against baseline · {(delta.pass_rate_delta * 100).toFixed(1)}pp
      </div>
      {delta.newly_failing.length > 0 ? (
        <p className="flex items-start gap-1">
          <MinusCircle className="size-3 shrink-0" aria-hidden />
          newly failing: <code className="font-mono">{delta.newly_failing.join(', ')}</code>
        </p>
      ) : null}
      {delta.newly_passing.length > 0 ? (
        <p className="flex items-start gap-1">
          <PlusCircle className="size-3 shrink-0" aria-hidden />
          newly passing: <code className="font-mono">{delta.newly_passing.join(', ')}</code>
        </p>
      ) : null}
      {delta.new_flags.length > 0 ? (
        <p>new flags: <code className="font-mono">{delta.new_flags.join(', ')}</code></p>
      ) : null}
    </div>
  );
}

function CaseRow({ result }: { result: CaseResult }) {
  const { Icon, tone } = verdictIcon(result.verdict);
  return (
    <li className="space-y-1 px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <Icon className={cn('size-3.5 shrink-0', tone)} aria-hidden />
        <code className="flex-1 font-mono">{result.case_id}</code>
        <span className="text-muted-foreground">{result.latency_ms}ms</span>
        <span className="text-muted-foreground">{result.tool_calls} tools</span>
        {result.score < 1 ? (
          <span className="font-mono text-muted-foreground">{result.score.toFixed(2)}</span>
        ) : null}
      </div>
      {result.reasons.length > 0 ? (
        <ul className="ml-5 list-disc text-muted-foreground">
          {result.reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function verdictIcon(v: Verdict): { Icon: typeof CheckCircle2; tone: string } {
  if (v === 'PASS') return { Icon: CheckCircle2, tone: 'text-emerald-500' };
  if (v === 'FAIL') return { Icon: XCircle, tone: 'text-destructive' };
  return { Icon: Flag, tone: 'text-amber-500' };
}

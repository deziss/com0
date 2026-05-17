'use client';

// Eval suite panel — composed from ReportCard + ReportDetail and adds
// the "Run eval" button. Drops into the agent detail page.

import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { PlayCircle, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  useEvalDatasets,
  useEvalReports,
  useRunEval,
  type ReportSummary,
} from '@/lib/hooks/use-evals';
import { ReportCard } from './report-card';
import { ReportDetail } from './report-detail';

interface Props {
  tenantId: string;
  projectId: string;
  agentId: string;
}

export function EvalSuitePanel({ tenantId, projectId, agentId }: Props) {
  const scope = { tenantId, projectId, agentId };
  const datasets = useEvalDatasets(scope);
  const reports = useEvalReports(scope);
  const run = useRunEval(scope);

  const [datasetId, setDatasetId] = useState<string>('');
  const [selectedReportId, setSelectedReportId] = useState<string | undefined>(undefined);

  // Default the dataset selector to the first one once datasets load.
  const defaultDatasetId = datasets.data?.[0]?.id;
  const effectiveDatasetId = datasetId || defaultDatasetId || '';

  // Most recent report = implicit baseline for the next run.
  const baselineId = useMemo<string | undefined>(() => {
    if (!reports.data || reports.data.length === 0) return undefined;
    return reports.data[0]?.id;
  }, [reports.data]);

  const onRun = () => {
    if (!effectiveDatasetId) {
      toast.error('No dataset selected');
      return;
    }
    run.mutate(
      { datasetId: effectiveDatasetId, baselineReportId: baselineId },
      {
        onSuccess: (r) => {
          toast.success(r.summary);
          setSelectedReportId(r.reportId);
        },
        onError: (err) => toast.error(`Run failed: ${err.message}`),
      },
    );
  };

  return (
    <section className="space-y-3">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Eval suite</h2>
          <p className="text-sm text-muted-foreground">
            Regression tests for this agent. Runs against a dataset and diffs the verdicts
            against the previous report to surface newly-failing cases.
          </p>
        </div>
        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <label htmlFor="ds" className="text-xs text-muted-foreground">
              Dataset
            </label>
            <select
              id="ds"
              value={effectiveDatasetId}
              onChange={(e) => setDatasetId(e.target.value)}
              disabled={datasets.isLoading || (datasets.data?.length ?? 0) === 0}
              className="block h-9 min-w-44 rounded-md border border-input bg-background px-2 text-sm"
            >
              {(datasets.data ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} · v{d.version}
                </option>
              ))}
              {(datasets.data?.length ?? 0) === 0 ? (
                <option value="">— no datasets —</option>
              ) : null}
            </select>
          </div>
          <Button onClick={onRun} disabled={run.isPending || !effectiveDatasetId}>
            {run.isPending ? (
              <Loader2 className="mr-1 size-4 animate-spin" aria-hidden />
            ) : (
              <PlayCircle className="mr-1 size-4" aria-hidden />
            )}
            {run.isPending ? 'Running…' : 'Run eval'}
          </Button>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="space-y-2">
          {reports.isLoading ? (
            <p className="text-sm text-muted-foreground">Loading reports…</p>
          ) : (reports.data?.length ?? 0) === 0 ? (
            <p className="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
              No runs yet. Run an eval to see verdicts.
            </p>
          ) : (
            (reports.data ?? []).map((r: ReportSummary) => (
              <ReportCard
                key={r.id}
                report={r}
                selected={r.id === selectedReportId}
                onSelect={() => setSelectedReportId(r.id)}
              />
            ))
          )}
        </div>
        <ReportDetail
          tenantId={tenantId}
          projectId={projectId}
          agentId={agentId}
          reportId={selectedReportId}
        />
      </div>
    </section>
  );
}

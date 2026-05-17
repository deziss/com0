// Hooks for the agent eval suite.
//
// The dashboard always goes through the control-plane gateway. The
// gateway proxies dataset CRUD straight through, and forwards `runs`
// to the AI plane's POST /v1/evals/runs after persisting the eval row.

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

// ---------- Shared types matching the Python wire shape -------------------

export type Verdict = 'PASS' | 'FAIL' | 'FLAG';

export interface ExpectedBehavior {
  output_schema?: Record<string, unknown> | null;
  must_contain?: string[];
  must_not_contain?: string[];
  allowed_tools?: string[] | null;
  rubric?: string | null;
  max_tool_calls?: number | null;
  latency_budget_ms?: number | null;
}

export interface EvalCase {
  id: string;
  name: string;
  input: Record<string, unknown>;
  expected: ExpectedBehavior;
  golden_trace?: unknown[] | null;
  tags?: string[];
}

export interface Dataset {
  id: string;
  name: string;
  version: number;
  fingerprint: string;
  description?: string;
  cases: EvalCase[];
  created_at?: string;
}

export interface CaseResult {
  case_id: string;
  verdict: Verdict;
  reasons: string[];
  latency_ms: number;
  tool_calls: number;
  score: number;
}

export interface AggregateVerdict {
  pass_count: number;
  fail_count: number;
  flag_count: number;
  pass_rate: number;
  fail_ids: string[];
  flag_ids: string[];
}

export interface RegressionDelta {
  newly_failing: string[];
  newly_passing: string[];
  pass_rate_delta: number;
  new_flags: string[];
}

export interface Report {
  dataset_id: string;
  dataset_version: number;
  dataset_fingerprint: string;
  agent_fingerprint: string;
  generated_at: number;
  early_stopped: boolean;
  aggregate: AggregateVerdict;
  results: CaseResult[];
}

export interface ReportSummary {
  id: string;
  dataset_id: string;
  dataset_version: number;
  agent_fingerprint: string;
  generated_at: string;
  pass_count: number;
  fail_count: number;
  flag_count: number;
  pass_rate: number;
  early_stopped: boolean;
  duration_ms: number | null;
  triggered_by: string;
}

interface AgentScope {
  tenantId: string;
  projectId: string;
  agentId: string;
}

const root = (s: AgentScope) =>
  `/v1/tenants/${s.tenantId}/projects/${s.projectId}/agents/${s.agentId}/evals`;

// ---------- Dataset CRUD --------------------------------------------------

export function useEvalDatasets(scope: AgentScope) {
  return useQuery<Dataset[]>({
    queryKey: ['eval-datasets', scope.agentId],
    enabled: Boolean(scope.tenantId && scope.projectId && scope.agentId),
    queryFn: () => api<Dataset[]>({ method: 'GET', path: `${root(scope)}/datasets` }),
  });
}

export function useSaveEvalDataset(scope: AgentScope) {
  const qc = useQueryClient();
  return useMutation<Dataset, Error, Dataset>({
    mutationFn: (dataset) =>
      api<Dataset>({
        method: 'PUT',
        path: `${root(scope)}/datasets/${dataset.id}`,
        body: dataset,
        // The dataset fingerprint is the natural idempotency boundary:
        // re-saving the same shape (e.g. dashboard re-mount) is a no-op.
        idempotencyKey: `eval-dataset:${dataset.id}:${dataset.fingerprint}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['eval-datasets', scope.agentId] }),
  });
}

// ---------- Report list + detail -----------------------------------------

export function useEvalReports(scope: AgentScope) {
  return useQuery<ReportSummary[]>({
    queryKey: ['eval-reports', scope.agentId],
    enabled: Boolean(scope.tenantId && scope.projectId && scope.agentId),
    queryFn: () => api<ReportSummary[]>({ method: 'GET', path: `${root(scope)}/reports` }),
  });
}

export interface ReportDetail {
  summary: ReportSummary;
  report: Report;
  delta: RegressionDelta | null;
}

export function useEvalReport(scope: AgentScope, reportId: string | undefined) {
  return useQuery<ReportDetail>({
    queryKey: ['eval-report', scope.agentId, reportId],
    enabled: Boolean(reportId),
    // Reports are immutable once written; aggressive cache is correct.
    staleTime: 10 * 60_000,
    queryFn: () =>
      api<ReportDetail>({ method: 'GET', path: `${root(scope)}/reports/${reportId}` }),
  });
}

// ---------- Trigger a run -------------------------------------------------

export interface RunInput {
  datasetId: string;
  // When set, the gateway looks up that report id and ships its content
  // to the AI plane so the diff can be computed server-side.
  baselineReportId?: string;
  maxConcurrency?: number;
  perCaseTimeoutSeconds?: number;
  maxFailures?: number;
  onlyTags?: string[];
}

export interface RunResponse {
  reportId: string;
  summary: string;
}

export function useRunEval(scope: AgentScope) {
  const qc = useQueryClient();
  return useMutation<RunResponse, Error, RunInput>({
    mutationFn: (input) =>
      api<RunResponse>({
        method: 'POST',
        path: `${root(scope)}/runs`,
        body: input,
        // Stable across rapid re-clicks of the same dataset+baseline,
        // bumps when either changes. Server-side TTL of 24h.
        idempotencyKey: `eval-run:${scope.agentId}:${input.datasetId}:${input.baselineReportId ?? 'none'}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['eval-reports', scope.agentId] }),
  });
}

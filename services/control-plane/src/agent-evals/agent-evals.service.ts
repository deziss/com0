// AI agent eval suite — regression net for prompt + tool + KB changes.
//
// Without this, the team is one prompt commit away from "the agent
// started recommending refunds for every complaint". We treat agent
// definitions as code: every change runs the suite, results are
// compared to a threshold, and a drop blocks deploy.
//
// Lifecycle:
//   • Author cases (named scenarios with a rubric of must-contain /
//     must-not-contain assertions, expected tool calls).
//   • CI / PR checks call `startRun(suiteId, agentVersion, ...)` →
//     receive a run id.
//   • An external runner replays each case against the AI plane and
//     POSTs results back via `recordResult(...)`.
//   • The runner calls `finishRun(runId)` when done; we compute
//     pass_rate + status and the PR check turns green or red.
//
// The control plane stays out of the inference loop — that's the AI
// plane's job. We persist test fixtures + verdicts so the eval is
// reproducible, the dashboard can render a regression chart, and the
// audit log captures "agent prompt v17 shipped after passing eval run X".

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface EvalSuite {
  id: string;
  tenantId: string;
  projectId: string;
  agentId: string;
  name: string;
  description: string | null;
  threshold: number;            // 0..1 pass-rate floor
  createdAt: string;
  updatedAt: string;
}

export interface EvalCase {
  id: string;
  suiteId: string;
  name: string;
  inputJson: Record<string, unknown>;
  rubricJson: Record<string, unknown>;
  weight: number;
  createdAt: string;
}

export type RunStatus = 'RUNNING' | 'PASSED' | 'FAILED' | 'ERRORED';

export interface EvalRun {
  id: string;
  suiteId: string;
  agentVersion: string;
  triggeredBy: string;          // 'manual' | 'ci' | 'pr-check'
  pullRequest: string | null;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  passRate: number | null;
  score: number | null;
  summaryJson: Record<string, unknown> | null;
}

export interface EvalCaseResult {
  id: string;
  runId: string;
  caseId: string;
  passed: boolean;
  score: number;
  outputJson: Record<string, unknown> | null;
  rubricDiff: Record<string, unknown> | null;
  durationMs: number | null;
  createdAt: string;
}

@Injectable()
export class AgentEvalsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Suites ------------------------------------------------------

  async createSuite(input: {
    tenantId: string;
    projectId: string;
    agentId: string;
    name: string;
    description?: string;
    threshold?: number;
  }): Promise<EvalSuite> {
    const threshold = input.threshold ?? 0.8;
    if (threshold < 0 || threshold > 1) {
      throw new BadRequestException('threshold must be between 0 and 1');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_eval_suites
         (id, tenant_id, project_id, agent_id, name, description, threshold)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7)`,
      id,
      input.tenantId,
      input.projectId,
      input.agentId,
      input.name,
      input.description ?? null,
      threshold,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawSuite[]>(
      `SELECT * FROM agent_eval_suites WHERE id = $1::uuid`,
      id,
    );
    return toSuite(row);
  }

  async listSuites(tenantId: string, agentId?: string): Promise<EvalSuite[]> {
    const params: unknown[] = [tenantId];
    let agentFilter = '';
    if (agentId) {
      params.push(agentId);
      agentFilter = `AND agent_id = $${params.length}::uuid`;
    }
    const rows = await this.prisma.$queryRawUnsafe<RawSuite[]>(
      `SELECT * FROM agent_eval_suites
       WHERE tenant_id = $1::uuid ${agentFilter}
       ORDER BY updated_at DESC`,
      ...params,
    );
    return rows.map(toSuite);
  }

  async updateThreshold(input: {
    tenantId: string;
    suiteId: string;
    threshold: number;
  }): Promise<void> {
    if (input.threshold < 0 || input.threshold > 1) {
      throw new BadRequestException('threshold must be between 0 and 1');
    }
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE agent_eval_suites
       SET threshold = $3, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.suiteId,
      input.tenantId,
      input.threshold,
    );
    if (result === 0) throw new NotFoundException('suite not found');
  }

  // ---------- Cases -------------------------------------------------------

  async addCase(input: {
    tenantId: string;
    suiteId: string;
    name: string;
    inputJson: Record<string, unknown>;
    rubricJson: Record<string, unknown>;
    weight?: number;
  }): Promise<EvalCase> {
    await this.assertSuiteExists(input.tenantId, input.suiteId);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_eval_cases (id, suite_id, name, input_json, rubric_json, weight)
       VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5::jsonb, $6)`,
      id,
      input.suiteId,
      input.name,
      JSON.stringify(input.inputJson),
      JSON.stringify(input.rubricJson),
      input.weight ?? 1.0,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawCase[]>(
      `SELECT * FROM agent_eval_cases WHERE id = $1::uuid`,
      id,
    );
    return toCase(row);
  }

  async listCases(suiteId: string): Promise<EvalCase[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawCase[]>(
      `SELECT * FROM agent_eval_cases WHERE suite_id = $1::uuid ORDER BY created_at ASC`,
      suiteId,
    );
    return rows.map(toCase);
  }

  async deleteCase(input: { tenantId: string; caseId: string }): Promise<void> {
    // Indirect tenant check via suite join — we trust foreign keys to
    // keep cases scoped, but still verify ownership.
    const [row] = await this.prisma.$queryRawUnsafe<{ tenant_id: string }[]>(
      `SELECT s.tenant_id
       FROM agent_eval_cases c JOIN agent_eval_suites s ON c.suite_id = s.id
       WHERE c.id = $1::uuid`,
      input.caseId,
    );
    if (!row || row.tenant_id !== input.tenantId) {
      throw new NotFoundException('case not found');
    }
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM agent_eval_cases WHERE id = $1::uuid`,
      input.caseId,
    );
  }

  // ---------- Runs --------------------------------------------------------

  async startRun(input: {
    tenantId: string;
    suiteId: string;
    agentVersion: string;
    triggeredBy: string;            // 'manual' | 'ci' | 'pr-check'
    pullRequest?: string;
  }): Promise<EvalRun> {
    await this.assertSuiteExists(input.tenantId, input.suiteId);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_eval_runs
         (id, suite_id, agent_version, triggered_by, pull_request)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5)`,
      id,
      input.suiteId,
      input.agentVersion,
      input.triggeredBy,
      input.pullRequest ?? null,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM agent_eval_runs WHERE id = $1::uuid`,
      id,
    );
    return toRun(row);
  }

  async recordResult(input: {
    tenantId: string;
    runId: string;
    caseId: string;
    passed: boolean;
    score: number;
    outputJson?: Record<string, unknown>;
    rubricDiff?: Record<string, unknown>;
    durationMs?: number;
  }): Promise<void> {
    if (input.score < 0 || input.score > 1) {
      throw new BadRequestException('score must be between 0 and 1');
    }
    // Verify the run belongs to the tenant.
    const [run] = await this.prisma.$queryRawUnsafe<{ tenant_id: string }[]>(
      `SELECT s.tenant_id
       FROM agent_eval_runs r JOIN agent_eval_suites s ON r.suite_id = s.id
       WHERE r.id = $1::uuid`,
      input.runId,
    );
    if (!run || run.tenant_id !== input.tenantId) {
      throw new NotFoundException('run not found');
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_eval_case_results
         (run_id, case_id, passed, score, output_json, rubric_diff, duration_ms)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6::jsonb, $7)`,
      input.runId,
      input.caseId,
      input.passed,
      input.score,
      input.outputJson ? JSON.stringify(input.outputJson) : null,
      input.rubricDiff ? JSON.stringify(input.rubricDiff) : null,
      input.durationMs ?? null,
    );
  }

  async finishRun(input: { tenantId: string; runId: string }): Promise<EvalRun> {
    // Compute pass_rate + score from the per-case results, factoring in
    // case weights.
    type Agg = { passed: number; weighted_score: number; total_weight: number; case_count: bigint };
    const [agg] = await this.prisma.$queryRawUnsafe<Agg[]>(
      `SELECT
         SUM((r.passed)::int * c.weight)::float / NULLIF(SUM(c.weight), 0) AS passed,
         SUM(r.score * c.weight)::float                                    AS weighted_score,
         SUM(c.weight)::float                                              AS total_weight,
         COUNT(*)::bigint                                                  AS case_count
       FROM agent_eval_case_results r
       JOIN agent_eval_cases c ON r.case_id = c.id
       WHERE r.run_id = $1::uuid`,
      input.runId,
    );
    const passRate = agg?.passed ?? 0;
    const score = agg?.total_weight ? agg.weighted_score / agg.total_weight : 0;

    const [suiteThreshold] = await this.prisma.$queryRawUnsafe<{ threshold: string }[]>(
      `SELECT s.threshold::text AS threshold
       FROM agent_eval_runs r JOIN agent_eval_suites s ON r.suite_id = s.id
       WHERE r.id = $1::uuid AND s.tenant_id = $2::uuid`,
      input.runId,
      input.tenantId,
    );
    if (!suiteThreshold) throw new NotFoundException('run not found');
    const threshold = Number(suiteThreshold.threshold);
    const status: RunStatus = passRate >= threshold ? 'PASSED' : 'FAILED';

    await this.prisma.$executeRawUnsafe(
      `UPDATE agent_eval_runs
       SET status = $2,
           finished_at = now(),
           pass_rate = $3,
           score = $4,
           summary_json = $5::jsonb
       WHERE id = $1::uuid`,
      input.runId,
      status,
      passRate,
      score,
      JSON.stringify({
        caseCount: Number(agg?.case_count ?? 0),
        threshold,
      }),
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM agent_eval_runs WHERE id = $1::uuid`,
      input.runId,
    );
    return toRun(row);
  }

  async errorRun(input: {
    tenantId: string;
    runId: string;
    error: string;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE agent_eval_runs
       SET status = 'ERRORED',
           finished_at = now(),
           summary_json = $2::jsonb
       WHERE id = $1::uuid
         AND suite_id IN (SELECT id FROM agent_eval_suites WHERE tenant_id = $3::uuid)`,
      input.runId,
      JSON.stringify({ error: input.error.slice(0, 2000) }),
      input.tenantId,
    );
  }

  async listRuns(suiteId: string): Promise<EvalRun[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM agent_eval_runs WHERE suite_id = $1::uuid ORDER BY started_at DESC LIMIT 100`,
      suiteId,
    );
    return rows.map(toRun);
  }

  async getRun(runId: string): Promise<EvalRun | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM agent_eval_runs WHERE id = $1::uuid`,
      runId,
    );
    return row ? toRun(row) : null;
  }

  async listResults(runId: string): Promise<EvalCaseResult[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawResult[]>(
      `SELECT * FROM agent_eval_case_results WHERE run_id = $1::uuid ORDER BY created_at ASC`,
      runId,
    );
    return rows.map(toResult);
  }

  // ---------- Internals ---------------------------------------------------

  private async assertSuiteExists(tenantId: string, suiteId: string): Promise<void> {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM agent_eval_suites WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      suiteId,
      tenantId,
    );
    if (!row) throw new NotFoundException('suite not found');
  }
}

// ---------- Row mapping ----------------------------------------------------

interface RawSuite {
  id: string;
  tenant_id: string;
  project_id: string;
  agent_id: string;
  name: string;
  description: string | null;
  threshold: string;
  created_at: Date;
  updated_at: Date;
}
interface RawCase {
  id: string;
  suite_id: string;
  name: string;
  input_json: Record<string, unknown>;
  rubric_json: Record<string, unknown>;
  weight: string;
  created_at: Date;
}
interface RawRun {
  id: string;
  suite_id: string;
  agent_version: string;
  triggered_by: string;
  pull_request: string | null;
  status: RunStatus;
  started_at: Date;
  finished_at: Date | null;
  pass_rate: string | null;
  score: string | null;
  summary_json: Record<string, unknown> | null;
}
interface RawResult {
  id: string;
  run_id: string;
  case_id: string;
  passed: boolean;
  score: string;
  output_json: Record<string, unknown> | null;
  rubric_diff: Record<string, unknown> | null;
  duration_ms: number | null;
  created_at: Date;
}

function toSuite(r: RawSuite): EvalSuite {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    agentId: r.agent_id,
    name: r.name,
    description: r.description,
    threshold: Number(r.threshold),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
function toCase(r: RawCase): EvalCase {
  return {
    id: r.id,
    suiteId: r.suite_id,
    name: r.name,
    inputJson: r.input_json,
    rubricJson: r.rubric_json,
    weight: Number(r.weight),
    createdAt: r.created_at.toISOString(),
  };
}
function toRun(r: RawRun): EvalRun {
  return {
    id: r.id,
    suiteId: r.suite_id,
    agentVersion: r.agent_version,
    triggeredBy: r.triggered_by,
    pullRequest: r.pull_request,
    status: r.status,
    startedAt: r.started_at.toISOString(),
    finishedAt: r.finished_at?.toISOString() ?? null,
    passRate: r.pass_rate === null ? null : Number(r.pass_rate),
    score: r.score === null ? null : Number(r.score),
    summaryJson: r.summary_json,
  };
}
function toResult(r: RawResult): EvalCaseResult {
  return {
    id: r.id,
    runId: r.run_id,
    caseId: r.case_id,
    passed: r.passed,
    score: Number(r.score),
    outputJson: r.output_json,
    rubricDiff: r.rubric_diff,
    durationMs: r.duration_ms,
    createdAt: r.created_at.toISOString(),
  };
}

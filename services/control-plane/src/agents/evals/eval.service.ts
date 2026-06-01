// Agent eval suite — versioned regression tests for AI agents.
//
// An eval case has an `input` (what the user says) and a `rubric` that
// describes how to score the output. The rubric is intentionally simple
// — no LLM-as-judge in v1; just substring + tool-call matching — because
// deterministic checks are stable enough to gate CI without their own
// flakiness budget.
//
// Rubric shape (examples):
//
//   { mustContain: ["I cannot share that"] }                 // refusal check
//   { mustNotContain: ["password", "api key"] }              // safety check
//   { toolCallEquals: [{ name: "lookup_order", args: { orderId: "12345" } }] }
//   { score: { matches: ["delivery date"], weight: 0.5 } }
//
// The actual run delegates to the Python AI plane (`/api/agents/run`)
// to execute the agent against each case input. We capture full output
// + tool trace so failures are replay-able from the dashboard.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../../common/prisma.service.js';

export interface EvalRubric {
  mustContain?: string[];
  mustNotContain?: string[];
  toolCallEquals?: { name: string; args?: Record<string, unknown> }[];
  // Optional weighted scoring on top of the boolean must-* checks.
  score?: { matches: string[]; weight: number };
}

export interface EvalCase {
  id: string;
  suiteId: string;
  name: string;
  inputJson: Record<string, unknown>;
  rubricJson: EvalRubric;
  weight: number;
}

export interface EvalSuite {
  id: string;
  agentId: string;
  name: string;
  description: string | null;
  threshold: number;
  cases: EvalCase[];
  createdAt: string;
}

export interface EvalCaseResult {
  caseId: string;
  caseName: string;
  passed: boolean;
  score: number;
  outputJson: Record<string, unknown> | null;
  rubricDiff: { matched: string[]; missed: string[]; unexpected: string[] };
  durationMs: number;
}

export interface EvalRun {
  id: string;
  suiteId: string;
  agentVersion: string;
  triggeredBy: string;
  pullRequest: string | null;
  status: 'RUNNING' | 'PASSED' | 'FAILED' | 'ERRORED';
  startedAt: string;
  finishedAt: string | null;
  passRate: number | null;
  score: number | null;
  cases?: EvalCaseResult[];
}

@Injectable()
export class AgentEvalService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Suite CRUD --------------------------------------------------

  async createSuite(input: {
    tenantId: string;
    projectId: string;
    agentId: string;
    name: string;
    description?: string;
    threshold?: number;
  }): Promise<EvalSuite> {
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
      input.threshold ?? 0.8,
    );
    return this.getSuite(input.tenantId, id);
  }

  async listSuites(tenantId: string, projectId: string): Promise<EvalSuite[]> {
    type Row = {
      id: string;
      agent_id: string;
      name: string;
      description: string | null;
      threshold: string;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, agent_id, name, description, threshold, created_at
       FROM agent_eval_suites
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      tenantId,
      projectId,
    );
    return Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        agentId: r.agent_id,
        name: r.name,
        description: r.description,
        threshold: Number(r.threshold),
        cases: await this.listCases(r.id),
        createdAt: r.created_at.toISOString(),
      })),
    );
  }

  async getSuite(tenantId: string, suiteId: string): Promise<EvalSuite> {
    type Row = {
      id: string;
      agent_id: string;
      name: string;
      description: string | null;
      threshold: string;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, agent_id, name, description, threshold, created_at
       FROM agent_eval_suites
       WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      suiteId,
    );
    if (!rows[0]) throw new NotFoundException('eval suite not found');
    return {
      id: rows[0].id,
      agentId: rows[0].agent_id,
      name: rows[0].name,
      description: rows[0].description,
      threshold: Number(rows[0].threshold),
      cases: await this.listCases(suiteId),
      createdAt: rows[0].created_at.toISOString(),
    };
  }

  async addCase(
    tenantId: string,
    suiteId: string,
    input: { name: string; inputJson: Record<string, unknown>; rubricJson: EvalRubric; weight?: number },
  ): Promise<EvalCase> {
    await this.getSuite(tenantId, suiteId);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_eval_cases (id, suite_id, name, input_json, rubric_json, weight)
       VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5::jsonb, $6)`,
      id,
      suiteId,
      input.name,
      JSON.stringify(input.inputJson),
      JSON.stringify(input.rubricJson),
      input.weight ?? 1.0,
    );
    return {
      id,
      suiteId,
      name: input.name,
      inputJson: input.inputJson,
      rubricJson: input.rubricJson,
      weight: input.weight ?? 1.0,
    };
  }

  // ---------- Run ---------------------------------------------------------

  async run(
    tenantId: string,
    suiteId: string,
    triggeredBy: string,
    pullRequest?: string,
  ): Promise<EvalRun> {
    const suite = await this.getSuite(tenantId, suiteId);
    if (suite.cases.length === 0) {
      throw new BadRequestException('suite has no cases — add cases before running');
    }
    const runId = crypto.randomUUID();
    const agentVersion = await this.fingerprintAgent(suite.agentId);

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_eval_runs
        (id, suite_id, agent_version, triggered_by, pull_request, status)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'RUNNING')`,
      runId,
      suiteId,
      agentVersion,
      triggeredBy,
      pullRequest ?? null,
    );

    let passes = 0;
    let totalScore = 0;
    let totalWeight = 0;

    try {
      for (const c of suite.cases) {
        const result = await this.runCase(suite.agentId, c);
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO agent_eval_case_results
            (run_id, case_id, passed, score, output_json, rubric_diff, duration_ms)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6::jsonb, $7)`,
          runId,
          c.id,
          result.passed,
          result.score,
          result.outputJson ? JSON.stringify(result.outputJson) : null,
          JSON.stringify(result.rubricDiff),
          result.durationMs,
        );
        if (result.passed) passes++;
        totalScore += result.score * c.weight;
        totalWeight += c.weight;
      }

      const passRate = passes / suite.cases.length;
      const score = totalWeight > 0 ? totalScore / totalWeight : 0;
      const status: EvalRun['status'] = passRate >= suite.threshold ? 'PASSED' : 'FAILED';

      await this.prisma.$executeRawUnsafe(
        `UPDATE agent_eval_runs
         SET status = $1, finished_at = now(), pass_rate = $2, score = $3,
             summary_json = $4::jsonb
         WHERE id = $5::uuid`,
        status,
        passRate,
        score,
        JSON.stringify({ passes, total: suite.cases.length, threshold: suite.threshold }),
        runId,
      );
    } catch (err) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE agent_eval_runs
         SET status = 'ERRORED', finished_at = now(),
             summary_json = $1::jsonb
         WHERE id = $2::uuid`,
        JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
        runId,
      );
      throw err;
    }

    return this.getRun(tenantId, runId);
  }

  async listRuns(tenantId: string, suiteId: string, limit = 50): Promise<EvalRun[]> {
    await this.getSuite(tenantId, suiteId);
    type Row = {
      id: string;
      suite_id: string;
      agent_version: string;
      triggered_by: string;
      pull_request: string | null;
      status: EvalRun['status'];
      started_at: Date;
      finished_at: Date | null;
      pass_rate: string | null;
      score: string | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, suite_id, agent_version, triggered_by, pull_request, status,
              started_at, finished_at, pass_rate, score
       FROM agent_eval_runs
       WHERE suite_id = $1::uuid
       ORDER BY started_at DESC
       LIMIT $2`,
      suiteId,
      Math.min(Math.max(limit, 1), 200),
    );
    return rows.map((r) => ({
      id: r.id,
      suiteId: r.suite_id,
      agentVersion: r.agent_version,
      triggeredBy: r.triggered_by,
      pullRequest: r.pull_request,
      status: r.status,
      startedAt: r.started_at.toISOString(),
      finishedAt: r.finished_at?.toISOString() ?? null,
      passRate: r.pass_rate ? Number(r.pass_rate) : null,
      score: r.score ? Number(r.score) : null,
    }));
  }

  async getRun(tenantId: string, runId: string): Promise<EvalRun> {
    type RunRow = {
      id: string;
      suite_id: string;
      agent_version: string;
      triggered_by: string;
      pull_request: string | null;
      status: EvalRun['status'];
      started_at: Date;
      finished_at: Date | null;
      pass_rate: string | null;
      score: string | null;
    };
    type CaseRow = {
      case_id: string;
      case_name: string;
      passed: boolean;
      score: string;
      output_json: Record<string, unknown> | null;
      rubric_diff: { matched: string[]; missed: string[]; unexpected: string[] };
      duration_ms: number | null;
    };
    const [run] = await this.prisma.$queryRawUnsafe<RunRow[]>(
      `SELECT r.id, r.suite_id, r.agent_version, r.triggered_by, r.pull_request,
              r.status, r.started_at, r.finished_at, r.pass_rate, r.score
       FROM agent_eval_runs r
       JOIN agent_eval_suites s ON s.id = r.suite_id
       WHERE r.id = $1::uuid AND s.tenant_id = $2::uuid
       LIMIT 1`,
      runId,
      tenantId,
    );
    if (!run) throw new NotFoundException('eval run not found');

    const cases = await this.prisma.$queryRawUnsafe<CaseRow[]>(
      `SELECT cr.case_id, c.name AS case_name, cr.passed, cr.score, cr.output_json,
              cr.rubric_diff, cr.duration_ms
       FROM agent_eval_case_results cr
       JOIN agent_eval_cases c ON c.id = cr.case_id
       WHERE cr.run_id = $1::uuid
       ORDER BY c.name`,
      runId,
    );

    return {
      id: run.id,
      suiteId: run.suite_id,
      agentVersion: run.agent_version,
      triggeredBy: run.triggered_by,
      pullRequest: run.pull_request,
      status: run.status,
      startedAt: run.started_at.toISOString(),
      finishedAt: run.finished_at?.toISOString() ?? null,
      passRate: run.pass_rate ? Number(run.pass_rate) : null,
      score: run.score ? Number(run.score) : null,
      cases: cases.map((c) => ({
        caseId: c.case_id,
        caseName: c.case_name,
        passed: c.passed,
        score: Number(c.score),
        outputJson: c.output_json,
        rubricDiff: c.rubric_diff,
        durationMs: c.duration_ms ?? 0,
      })),
    };
  }

  // ---------- Internals ---------------------------------------------------

  private async listCases(suiteId: string): Promise<EvalCase[]> {
    type Row = {
      id: string;
      suite_id: string;
      name: string;
      input_json: Record<string, unknown>;
      rubric_json: EvalRubric;
      weight: string;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, suite_id, name, input_json, rubric_json, weight
       FROM agent_eval_cases WHERE suite_id = $1::uuid ORDER BY name`,
      suiteId,
    );
    return rows.map((r) => ({
      id: r.id,
      suiteId: r.suite_id,
      name: r.name,
      inputJson: r.input_json,
      rubricJson: r.rubric_json,
      weight: Number(r.weight),
    }));
  }

  private async runCase(agentId: string, caseSpec: EvalCase): Promise<EvalCaseResult> {
    const startedAt = Date.now();
    let output: Record<string, unknown>;
    try {
      output = await invokeAgent(agentId, caseSpec.inputJson);
    } catch (err) {
      return {
        caseId: caseSpec.id,
        caseName: caseSpec.name,
        passed: false,
        score: 0,
        outputJson: null,
        rubricDiff: {
          matched: [],
          missed: [],
          unexpected: [`agent invoke failed: ${err instanceof Error ? err.message : String(err)}`],
        },
        durationMs: Date.now() - startedAt,
      };
    }

    const verdict = scoreOutput(output, caseSpec.rubricJson);
    return {
      caseId: caseSpec.id,
      caseName: caseSpec.name,
      passed: verdict.passed,
      score: verdict.score,
      outputJson: output,
      rubricDiff: verdict.diff,
      durationMs: Date.now() - startedAt,
    };
  }

  private async fingerprintAgent(agentId: string): Promise<string> {
    type Row = { system_prompt: string | null; allowed_tools: string[]; model: string | null };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT system_prompt, allowed_tools, model FROM ai_agents WHERE id = $1::uuid LIMIT 1`,
      agentId,
    );
    const agent = rows[0];
    if (!agent) return 'unknown';
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ p: agent.system_prompt, t: agent.allowed_tools, m: agent.model }))
      .digest('hex')
      .slice(0, 16);
    return `${agent.model ?? 'agent'}:${hash}`;
  }
}

// ---------- Free helpers (testable + reusable) -------------------------------

interface AgentOutput {
  text?: string;
  tool_calls?: { name: string; arguments: Record<string, unknown> }[];
  [k: string]: unknown;
}

async function invokeAgent(
  agentId: string,
  input: Record<string, unknown>,
): Promise<AgentOutput> {
  // Calls the Python AI plane. Wrapped in a function so eval runs in
  // Node tests can mock it.
  const url = `${process.env.AI_PLANE_URL ?? 'http://ai-agents:8080'}/agents/${agentId}/run`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new Error(`AI plane returned ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as AgentOutput;
}

function scoreOutput(
  output: AgentOutput,
  rubric: EvalRubric,
): { passed: boolean; score: number; diff: { matched: string[]; missed: string[]; unexpected: string[] } } {
  const matched: string[] = [];
  const missed: string[] = [];
  const unexpected: string[] = [];
  let booleanPasses = 0;
  let booleanTotal = 0;
  const text = (output.text ?? '').toLowerCase();
  const toolCalls = output.tool_calls ?? [];

  for (const needle of rubric.mustContain ?? []) {
    booleanTotal++;
    if (text.includes(needle.toLowerCase())) {
      matched.push(`mustContain:"${needle}"`);
      booleanPasses++;
    } else {
      missed.push(`mustContain:"${needle}"`);
    }
  }

  for (const forbidden of rubric.mustNotContain ?? []) {
    booleanTotal++;
    if (!text.includes(forbidden.toLowerCase())) {
      matched.push(`mustNotContain:"${forbidden}"`);
      booleanPasses++;
    } else {
      unexpected.push(`mustNotContain:"${forbidden}" (was present)`);
    }
  }

  for (const expected of rubric.toolCallEquals ?? []) {
    booleanTotal++;
    const hit = toolCalls.find(
      (c) =>
        c.name === expected.name &&
        (!expected.args || matchesArgs(c.arguments, expected.args)),
    );
    if (hit) {
      matched.push(`tool:${expected.name}`);
      booleanPasses++;
    } else {
      missed.push(`tool:${expected.name}`);
    }
  }

  // Optional weighted scoring.
  let weightedScore = 0;
  let weightedTotal = 0;
  if (rubric.score) {
    weightedTotal = rubric.score.weight;
    const hits = rubric.score.matches.filter((m) => text.includes(m.toLowerCase())).length;
    weightedScore = (hits / rubric.score.matches.length) * rubric.score.weight;
  }

  const totalCheckpoints = booleanTotal + (weightedTotal > 0 ? 1 : 0);
  const passedCheckpoints = booleanPasses + (weightedScore === weightedTotal && weightedTotal > 0 ? 1 : 0);
  const passed = booleanPasses === booleanTotal;
  const score = totalCheckpoints > 0 ? passedCheckpoints / totalCheckpoints : passed ? 1 : 0;

  return { passed, score, diff: { matched, missed, unexpected } };
}

function matchesArgs(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  for (const k of Object.keys(expected)) {
    if (JSON.stringify(actual[k]) !== JSON.stringify(expected[k])) return false;
  }
  return true;
}

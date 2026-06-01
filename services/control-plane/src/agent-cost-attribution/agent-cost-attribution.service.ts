// AI agent cost attribution by tool call.
//
// agent-budgets enforces caps at the tenant level; this module is the
// drilldown — "this agent's cost is 78% LLM input tokens, 14% RAG,
// 8% transcription". Each call into the LLM, each RAG lookup, each
// custom tool invocation gets a row. The agent runtime pipes those
// rows in via `record()`.
//
// Cost is stored in millicents (1/1000 of a USD cent) so a $0.0003
// RAG hit doesn't round to zero. The dashboard renders in cents/USD;
// the worker rolls millicents into the daily attribution table.

import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { AgentBudgetsService } from '../agent-budgets/agent-budgets.service.js';

export type ToolKind =
  | 'LLM'
  | 'TOOL'
  | 'RAG'
  | 'TRANSCRIPTION'
  | 'TTS'
  | 'EXTERNAL_API';

export type ToolOutcome = 'OK' | 'ERROR' | 'TIMEOUT';

export interface ToolCall {
  id: string;
  tenantId: string;
  projectId: string;
  agentId: string;
  agentRunId: string;
  kind: ToolKind;
  target: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costMillicents: number;
  latencyMs: number | null;
  outcome: ToolOutcome;
  errorMessage: string | null;
  metadata: Record<string, unknown> | null;
  occurredAt: string;
}

export interface CostBreakdown {
  kind: ToolKind;
  target: string;
  calls: number;
  costMillicents: number;
  errorCalls: number;
  avgLatencyMs: number | null;
}

const MAX_METADATA_BYTES = 4 * 1024;

@Injectable()
export class AgentCostAttributionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly budgets: AgentBudgetsService,
  ) {}

  // ---------- Record ------------------------------------------------------

  async record(input: {
    tenantId: string;
    projectId: string;
    agentId: string;
    agentRunId: string;
    kind: ToolKind;
    target: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costMillicents: number;
    latencyMs?: number;
    outcome?: ToolOutcome;
    errorMessage?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    if (input.costMillicents < 0) {
      throw new BadRequestException('costMillicents cannot be negative');
    }
    let metadataJson: string | null = null;
    if (input.metadata) {
      metadataJson = JSON.stringify(input.metadata);
      if (Buffer.byteLength(metadataJson, 'utf8') > MAX_METADATA_BYTES) {
        throw new BadRequestException(`metadata exceeds ${MAX_METADATA_BYTES} bytes`);
      }
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_tool_calls
         (tenant_id, project_id, agent_id, agent_run_id, kind, target,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          cost_millicents, latency_ms, outcome, error_message, metadata)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
               $7, $8, $9, $10,
               $11, $12, COALESCE($13, 'OK'), $14, $15::jsonb)`,
      input.tenantId,
      input.projectId,
      input.agentId,
      input.agentRunId,
      input.kind,
      input.target,
      input.inputTokens ?? null,
      input.outputTokens ?? null,
      input.cacheReadTokens ?? null,
      input.cacheWriteTokens ?? null,
      input.costMillicents,
      input.latencyMs ?? null,
      input.outcome,
      input.errorMessage ?? null,
      metadataJson,
    );
    await this.budgets
      .recordSpend({
        tenantId: input.tenantId,
        projectId: input.projectId,
        micros: input.costMillicents * 10,
      })
      .catch(() => undefined);
  }

  // ---------- Rollup worker ----------------------------------------------

  async rollupDay(day: string): Promise<{ rowsWritten: number }> {
    const date = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('day must be YYYY-MM-DD');
    }
    const rows = await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_cost_daily
         (tenant_id, project_id, agent_id, kind, target, day,
          calls, cost_millicents, error_calls, avg_latency_ms)
       SELECT tenant_id, project_id, agent_id, kind, target, ($1::date) AS day,
              COUNT(*)::int                                        AS calls,
              SUM(cost_millicents)::bigint                          AS cost_millicents,
              SUM(CASE WHEN outcome <> 'OK' THEN 1 ELSE 0 END)::int AS error_calls,
              AVG(latency_ms)::int                                  AS avg_latency_ms
       FROM agent_tool_calls
       WHERE occurred_at >= $1::date AND occurred_at < ($1::date + INTERVAL '1 day')
       GROUP BY tenant_id, project_id, agent_id, kind, target
       ON CONFLICT (agent_id, kind, target, day) DO UPDATE SET
         calls = EXCLUDED.calls,
         cost_millicents = EXCLUDED.cost_millicents,
         error_calls = EXCLUDED.error_calls,
         avg_latency_ms = EXCLUDED.avg_latency_ms`,
      date,
    );
    return { rowsWritten: rows };
  }

  // ---------- Read --------------------------------------------------------

  async runCalls(runId: string): Promise<ToolCall[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawCall[]>(
      `SELECT * FROM agent_tool_calls
       WHERE agent_run_id = $1::uuid
       ORDER BY occurred_at ASC`,
      runId,
    );
    return rows.map(toCall);
  }

  async agentBreakdown(input: {
    tenantId: string;
    agentId: string;
    days?: number;
  }): Promise<CostBreakdown[]> {
    const days = input.days ?? 30;
    type Row = {
      kind: ToolKind;
      target: string;
      calls: bigint;
      cost_millicents: bigint;
      error_calls: bigint;
      avg_latency_ms: number | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT kind, target,
              SUM(calls)::bigint           AS calls,
              SUM(cost_millicents)::bigint AS cost_millicents,
              SUM(error_calls)::bigint     AS error_calls,
              AVG(avg_latency_ms)::int     AS avg_latency_ms
       FROM agent_cost_daily
       WHERE tenant_id = $1::uuid
         AND agent_id = $2::uuid
         AND day >= (now() - ($3 || ' days')::interval)::date
       GROUP BY kind, target
       ORDER BY SUM(cost_millicents) DESC`,
      input.tenantId,
      input.agentId,
      String(days),
    );
    return rows.map((r) => ({
      kind: r.kind,
      target: r.target,
      calls: Number(r.calls),
      costMillicents: Number(r.cost_millicents),
      errorCalls: Number(r.error_calls),
      avgLatencyMs: r.avg_latency_ms,
    }));
  }

  async tenantBreakdownByKind(input: {
    tenantId: string;
    days?: number;
  }): Promise<{ kind: ToolKind; costMillicents: number; calls: number }[]> {
    const days = input.days ?? 30;
    type Row = { kind: ToolKind; cost_millicents: bigint; calls: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT kind,
              SUM(cost_millicents)::bigint AS cost_millicents,
              SUM(calls)::bigint           AS calls
       FROM agent_cost_daily
       WHERE tenant_id = $1::uuid
         AND day >= (now() - ($2 || ' days')::interval)::date
       GROUP BY kind
       ORDER BY SUM(cost_millicents) DESC`,
      input.tenantId,
      String(days),
    );
    return rows.map((r) => ({
      kind: r.kind,
      costMillicents: Number(r.cost_millicents),
      calls: Number(r.calls),
    }));
  }

  async topAgentsBySpend(input: { tenantId: string; days?: number; limit?: number }): Promise<{
    agentId: string;
    costMillicents: number;
    calls: number;
  }[]> {
    const days = input.days ?? 30;
    const limit = Math.min(input.limit ?? 25, 200);
    type Row = { agent_id: string; cost_millicents: bigint; calls: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT agent_id,
              SUM(cost_millicents)::bigint AS cost_millicents,
              SUM(calls)::bigint           AS calls
       FROM agent_cost_daily
       WHERE tenant_id = $1::uuid
         AND day >= (now() - ($2 || ' days')::interval)::date
       GROUP BY agent_id
       ORDER BY SUM(cost_millicents) DESC
       LIMIT $3`,
      input.tenantId,
      String(days),
      limit,
    );
    return rows.map((r) => ({
      agentId: r.agent_id,
      costMillicents: Number(r.cost_millicents),
      calls: Number(r.calls),
    }));
  }
}

interface RawCall {
  id: string;
  tenant_id: string;
  project_id: string;
  agent_id: string;
  agent_run_id: string;
  kind: ToolKind;
  target: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_millicents: bigint | number;
  latency_ms: number | null;
  outcome: ToolOutcome;
  error_message: string | null;
  metadata: Record<string, unknown> | null;
  occurred_at: Date;
}

function toCall(r: RawCall): ToolCall {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    agentId: r.agent_id,
    agentRunId: r.agent_run_id,
    kind: r.kind,
    target: r.target,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    costMillicents: Number(r.cost_millicents),
    latencyMs: r.latency_ms,
    outcome: r.outcome,
    errorMessage: r.error_message,
    metadata: r.metadata,
    occurredAt: r.occurred_at.toISOString(),
  };
}

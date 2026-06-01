// Workflow run history + replay surface.
//
// The runtime (Temporal worker in production) writes runs + steps
// here. The dashboard reads them to render the timeline and lets
// operators replay a failed run from any step.
//
// "Replay" here means: clone the original run + dispatch it back into
// the runtime with the same input. We don't try to resume from the
// failed step — Temporal's own activity-replay handles that during a
// run; this surface is for the case where the run finished FAILED
// and the operator has fixed the underlying issue and wants to retry.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../../common/prisma.service.js';

export interface WorkflowRun {
  id: string;
  workflowId: string;
  triggerKind: string;
  triggerPayload: Record<string, unknown> | null;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'TIMED_OUT' | 'REPLAYED' | 'CANCELLED';
  parentRunId: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  lastError: string | null;
}

export interface WorkflowRunStep {
  id: string;
  runId: string;
  stepId: string;
  stepKind: string;
  status: 'STARTED' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED';
  inputJson: Record<string, unknown> | null;
  outputJson: Record<string, unknown> | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

@Injectable()
export class WorkflowRunsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Reads ------------------------------------------------------

  async list(
    tenantId: string,
    projectId: string,
    opts: { workflowId?: string; status?: string; limit?: number } = {},
  ): Promise<WorkflowRun[]> {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    let query = `SELECT * FROM workflow_runs WHERE tenant_id = $1::uuid AND project_id = $2::uuid`;
    const params: any[] = [tenantId, projectId, limit];
    
    if (opts.workflowId) {
      params.push(opts.workflowId);
      query += ` AND workflow_id = $${params.length}::uuid`;
    }
    if (opts.status) {
      params.push(opts.status);
      query += ` AND status = $${params.length}`;
    }
    query += ` ORDER BY started_at DESC LIMIT $3`;

    type Row = RawRun;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(query, ...params);
    return rows.map(toRun);
  }

  async get(tenantId: string, runId: string): Promise<WorkflowRun> {
    const rows = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM workflow_runs WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      runId,
    );
    if (!rows[0]) throw new NotFoundException('run not found');
    return toRun(rows[0]);
  }

  async steps(tenantId: string, runId: string): Promise<WorkflowRunStep[]> {
    await this.get(tenantId, runId);
    type Row = {
      id: string;
      run_id: string;
      step_id: string;
      step_kind: string;
      status: WorkflowRunStep['status'];
      input_json: Record<string, unknown> | null;
      output_json: Record<string, unknown> | null;
      error_message: string | null;
      started_at: Date;
      finished_at: Date | null;
      duration_ms: number | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, run_id, step_id, step_kind, status, input_json, output_json,
              error_message, started_at, finished_at, duration_ms
       FROM workflow_run_steps
       WHERE run_id = $1::uuid
       ORDER BY started_at ASC`,
      runId,
    );
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      stepId: r.step_id,
      stepKind: r.step_kind,
      status: r.status,
      inputJson: r.input_json,
      outputJson: r.output_json,
      errorMessage: r.error_message,
      startedAt: r.started_at.toISOString(),
      finishedAt: r.finished_at?.toISOString() ?? null,
      durationMs: r.duration_ms,
    }));
  }

  // Roll-up for the workflow detail page: how many runs / failures /
  // p50/p95 over the window. Single query so the dashboard doesn't
  // have to splice three.
  async metrics(
    tenantId: string,
    projectId: string,
    workflowId: string,
    days = 7,
  ): Promise<{
    total: number;
    completed: number;
    failed: number;
    p50DurationMs: number;
    p95DurationMs: number;
  }> {
    type Row = { total: bigint; completed: bigint; failed: bigint; p50: number; p95: number };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT
         COUNT(*)::bigint AS total,
         COUNT(*) FILTER (WHERE status = 'COMPLETED')::bigint AS completed,
         COUNT(*) FILTER (WHERE status IN ('FAILED','TIMED_OUT'))::bigint AS failed,
         COALESCE(percentile_cont(0.50) WITHIN GROUP (ORDER BY duration_ms), 0) AS p50,
         COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms), 0) AS p95
       FROM workflow_runs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND workflow_id = $3::uuid
         AND started_at >= now() - ($4 || ' days')::interval`,
      tenantId,
      projectId,
      workflowId,
      days,
    );
    const r = rows[0] ?? { total: 0n, completed: 0n, failed: 0n, p50: 0, p95: 0 };
    return {
      total: Number(r.total),
      completed: Number(r.completed),
      failed: Number(r.failed),
      p50DurationMs: Math.round(r.p50),
      p95DurationMs: Math.round(r.p95),
    };
  }

  // ---------- Replay -----------------------------------------------------

  // Clone the original trigger payload + dispatch a new run with
  // `parent_run_id` pointing at the failed one. Production hands this
  // off to Temporal via a `signalWithStart`; the dev path just creates
  // the row + lets the local executor pick it up.
  async replay(input: { tenantId: string; runId: string }): Promise<WorkflowRun> {
    const original = await this.get(input.tenantId, input.runId);
    if (original.status === 'RUNNING') {
      throw new BadRequestException('cannot replay a run that is still RUNNING');
    }
    const newId = crypto.randomUUID();
    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `INSERT INTO workflow_runs
          (id, tenant_id, project_id, workflow_id, trigger_kind, trigger_json,
           status, parent_run_id)
         SELECT $1::uuid, tenant_id, project_id, workflow_id,
                'replay', trigger_json, 'RUNNING', id
         FROM workflow_runs WHERE id = $2::uuid`,
        newId,
        input.runId,
      ),
      this.prisma.$executeRawUnsafe(
        `UPDATE workflow_runs SET status = 'REPLAYED' WHERE id = $1::uuid AND status = 'FAILED'`,
        input.runId,
      ),
    ]);
    return this.get(input.tenantId, newId);
  }

  // ---------- Worker ingest ---------------------------------------------
  //
  // The runtime calls these from inside an activity to attach a step
  // trace to its run. We don't expose them on the API surface in this
  // service; they're consumed via gRPC in production.

  async startStep(input: {
    runId: string;
    stepId: string;
    stepKind: string;
    inputJson?: Record<string, unknown> | null;
  }): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO workflow_run_steps (id, run_id, step_id, step_kind, status, input_json)
       VALUES ($1::uuid, $2::uuid, $3, $4, 'STARTED', $5::jsonb)`,
      id,
      input.runId,
      input.stepId,
      input.stepKind,
      JSON.stringify(input.inputJson ?? null),
    );
    return { id };
  }

  async finishStep(input: {
    stepRowId: string;
    status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED';
    outputJson?: Record<string, unknown> | null;
    errorMessage?: string;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE workflow_run_steps
       SET status = $1, output_json = $2::jsonb, error_message = $3,
           finished_at = now(),
           duration_ms = EXTRACT(MILLISECONDS FROM (now() - started_at))::int
       WHERE id = $4::uuid`,
      input.status,
      JSON.stringify(input.outputJson ?? null),
      input.errorMessage ?? null,
      input.stepRowId,
    );
  }
}

interface RawRun {
  id: string;
  workflow_id: string;
  trigger_kind: string;
  trigger_payload: Record<string, unknown> | null;
  status: WorkflowRun['status'];
  parent_run_id: string | null;
  started_at: Date;
  finished_at: Date | null;
  duration_ms: number | null;
  last_error: string | null;
}

function toRun(r: RawRun): WorkflowRun {
  return {
    id: r.id,
    workflowId: r.workflow_id,
    triggerKind: r.trigger_kind,
    triggerPayload: r.trigger_payload,
    status: r.status,
    parentRunId: r.parent_run_id,
    startedAt: r.started_at.toISOString(),
    finishedAt: r.finished_at?.toISOString() ?? null,
    durationMs: r.duration_ms,
    lastError: r.last_error,
  };
}

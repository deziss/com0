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
    type Row = RawRun;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM workflow_runs 
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND ($4::uuid IS NULL OR workflow_id = $4::uuid)
         AND ($5::text IS NULL OR status = $5)
       ORDER BY started_at DESC LIMIT $3`,
      tenantId, projectId, limit,
      opts.workflowId ?? null,
      opts.status ?? null,
    );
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
          (id, tenant_id, project_id, workflow_id, workflow_version_id, temporal_workflow_id, trigger_kind, trigger_json,
           status, parent_run_id)
         SELECT $1::uuid, tenant_id, project_id, workflow_id, workflow_version_id, $3,
                'replay', trigger_json, 'RUNNING', id
         FROM workflow_runs WHERE id = $2::uuid`,
        newId,
        input.runId,
        crypto.randomUUID(),
      ),
      this.prisma.$executeRawUnsafe(
        `UPDATE workflow_runs SET status = 'REPLAYED' WHERE id = $1::uuid AND status = 'FAILED'`,
        input.runId,
      ),
    ]);
    return this.get(input.tenantId, newId);
  }

  // ---------- Event fan-out ---------------------------------------------
  //
  // Producers (bounce-handler, inbound-observer, tracking, etc.) call this
  // best-effort when a domain event fires. We find every PUBLISHED workflow
  // in the (tenant, project) whose triggers match `eventKind` and create a
  // RUNNING WorkflowRun for each — the workflow-runtime worker (Temporal in
  // prod) then drives execution. One bad workflow can't block the others;
  // callers wrap this in `.catch(() => undefined)` so the fan-out never
  // breaks the underlying operation.
  //
  // Trigger-match is intentionally permissive about the triggers_json shape
  // because the DSL stores it as free-form jsonb. A workflow matches when
  // its triggers_json:
  //   • is a string equal to eventKind, or
  //   • is an array containing that string, or an object with
  //     event|kind|type|on === eventKind, or
  //   • is an object with an `events`/`triggers` array matching by string or
  //     by event|kind|type|on, or a top-level event|kind|type|on field.
  // A `"*"` wildcard in any of those positions matches every event.
  async fireForEvent(input: {
    tenantId: string;
    projectId: string;
    eventKind: string;
    payload?: Record<string, unknown>;
  }): Promise<{ runId: string; workflowId: string }[]> {
    type Row = { id: string; active_version_id: string | null; triggers_json: unknown };
    const candidates = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, active_version_id, triggers_json
         FROM workflows
        WHERE tenant_id = $1::uuid AND project_id = $2::uuid
          AND status = 'PUBLISHED' AND deleted_at IS NULL`,
      input.tenantId,
      input.projectId,
    );

    const matched = candidates.filter((w) => triggerMatches(w.triggers_json, input.eventKind));
    const out: { runId: string; workflowId: string }[] = [];
    const payloadJson = JSON.stringify(input.payload ?? {});

    for (const wf of matched) {
      const runId = crypto.randomUUID();
      const temporalWorkflowId = `evt-${wf.id}-${runId}`;
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO workflow_runs
           (id, tenant_id, project_id, workflow_id, workflow_version_id,
            temporal_workflow_id, status, trigger_kind, trigger_json, input_json)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, 'RUNNING', $7, $8::jsonb, $8::jsonb)`,
        runId,
        input.tenantId,
        input.projectId,
        wf.id,
        wf.active_version_id,
        temporalWorkflowId,
        input.eventKind,
        payloadJson,
      );
      out.push({ runId, workflowId: wf.id });
    }
    return out;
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

// Permissive matcher over the free-form triggers_json. See fireForEvent.
function triggerMatches(triggers: unknown, eventKind: string): boolean {
  if (triggers == null) return false;

  const matchesAtom = (atom: unknown): boolean => {
    if (typeof atom === 'string') return atom === eventKind || atom === '*';
    if (atom && typeof atom === 'object') {
      const o = atom as Record<string, unknown>;
      return [o.event, o.kind, o.type, o.on].some(
        (v) => typeof v === 'string' && (v === eventKind || v === '*'),
      );
    }
    return false;
  };

  if (typeof triggers === 'string') return matchesAtom(triggers);
  if (Array.isArray(triggers)) return triggers.some(matchesAtom);

  if (typeof triggers === 'object') {
    const o = triggers as Record<string, unknown>;
    if (matchesAtom(o)) return true;
    for (const key of ['events', 'triggers'] as const) {
      const arr = o[key];
      if (Array.isArray(arr) && arr.some(matchesAtom)) return true;
    }
  }
  return false;
}

interface RawRun {
  id: string;
  workflow_id: string;
  trigger_kind: string;
  trigger_json: Record<string, unknown> | null;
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
    triggerPayload: r.trigger_json,
    status: r.status,
    parentRunId: r.parent_run_id,
    startedAt: r.started_at.toISOString(),
    finishedAt: r.finished_at?.toISOString() ?? null,
    durationMs: r.duration_ms,
    lastError: r.last_error,
  };
}

// Provider failover chaos runner.
//
// We let an operator schedule a controlled fault — "make Twilio's SMS
// path return 401 for 15 minutes starting at 14:00 UTC". When the
// exercise fires, the dispatcher reads the active fault from this
// table on every send and either fails immediately (so the routing
// optimizer pivots to the next provider) or adds latency / throttles.
// The dispatcher's behaviour during the exercise is what gets
// measured.
//
// Safety properties baked in:
//
//   • One active exercise per tenant — the unique partial index in
//     the migration enforces it.
//   • Max 30-minute window — we refuse longer schedules on create.
//   • The dispatcher's read of the active fault is on a 5-second
//     in-process cache so an immediate `abort()` flushes within that
//     window.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type FaultKind = 'BREAKER_OPEN' | 'AUTH_FAIL' | 'LATENCY' | 'RATE_LIMIT';

export interface ChaosExercise {
  id: string;
  tenantId: string;
  projectId: string | null;
  faultKind: FaultKind;
  targetChannel: string;
  targetProvider: string;
  faultParams: Record<string, unknown>;
  scheduledStart: string;
  scheduledEnd: string;
  actualStart: string | null;
  actualEnd: string | null;
  status: 'SCHEDULED' | 'RUNNING' | 'COMPLETED' | 'ABORTED' | 'FAILED';
  abortReason: string | null;
  verdict: string | null;
  runbookLink: string | null;
  createdAt: string;
}

export interface ChaosObservation {
  bucketAt: string;
  fallbackProvider: string | null;
  successRate: number;
  p95LatencyMs: number | null;
  failoverRate: number | null;
}

const MAX_WINDOW_MS = 30 * 60 * 1000;

@Injectable()
export class ChaosService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Schedule ---------------------------------------------------

  async schedule(input: {
    tenantId: string;
    projectId?: string | null;
    faultKind: FaultKind;
    targetChannel: string;
    targetProvider: string;
    faultParams?: Record<string, unknown>;
    scheduledStart: string;
    scheduledEnd: string;
    runbookLink?: string;
    requestedBy: string;
  }): Promise<ChaosExercise> {
    const start = new Date(input.scheduledStart);
    const end = new Date(input.scheduledEnd);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      throw new BadRequestException('invalid scheduledStart / scheduledEnd');
    }
    if (end.getTime() <= start.getTime()) {
      throw new BadRequestException('scheduledEnd must be after scheduledStart');
    }
    if (end.getTime() - start.getTime() > MAX_WINDOW_MS) {
      throw new BadRequestException('chaos windows are capped at 30 minutes');
    }
    if (start.getTime() < Date.now() - 60_000) {
      throw new BadRequestException('scheduledStart must be in the future');
    }

    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO chaos_exercises
          (id, tenant_id, project_id, fault_kind, target_channel, target_provider,
           fault_params, scheduled_start, scheduled_end, runbook_link, requested_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::uuid)`,
        id,
        input.tenantId,
        input.projectId ?? null,
        input.faultKind,
        input.targetChannel,
        input.targetProvider,
        JSON.stringify(input.faultParams ?? {}),
        start,
        end,
        input.runbookLink ?? null,
        input.requestedBy,
      );
    } catch (err) {
      if (/unique/i.test(err instanceof Error ? err.message : '')) {
        throw new BadRequestException('a chaos exercise is already scheduled for this tenant');
      }
      throw err;
    }
    return this.get(input.tenantId, id);
  }

  async abort(input: { tenantId: string; id: string; reason: string }): Promise<ChaosExercise> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE chaos_exercises
       SET status = 'ABORTED', abort_reason = $1, actual_end = now()
       WHERE id = $2::uuid AND tenant_id = $3::uuid AND status IN ('SCHEDULED','RUNNING')`,
      input.reason.slice(0, 500),
      input.id,
      input.tenantId,
    );
    return this.get(input.tenantId, input.id);
  }

  // ---------- Lifecycle (called by the chaos worker) -------------------

  async start(id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE chaos_exercises
       SET status = 'RUNNING', actual_start = now()
       WHERE id = $1::uuid AND status = 'SCHEDULED'`,
      id,
    );
  }

  async complete(input: { id: string; verdict?: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE chaos_exercises
       SET status = 'COMPLETED', actual_end = now(), verdict = $1
       WHERE id = $2::uuid AND status = 'RUNNING'`,
      input.verdict ?? null,
      input.id,
    );
  }

  // The dispatcher's hot path calls this on every send. We return the
  // active fault (if any) for the (channel, provider) being sent on.
  // A null result = no active fault = behave normally.
  async activeFor(input: {
    tenantId: string;
    channel: string;
    provider: string;
  }): Promise<{ id: string; faultKind: FaultKind; faultParams: Record<string, unknown> } | null> {
    type Row = {
      id: string;
      fault_kind: FaultKind;
      fault_params: Record<string, unknown>;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, fault_kind, fault_params
       FROM chaos_exercises
       WHERE tenant_id = $1::uuid AND target_channel = $2 AND target_provider = $3
         AND status = 'RUNNING'
         AND scheduled_start <= now() AND scheduled_end >= now()
       LIMIT 1`,
      input.tenantId,
      input.channel,
      input.provider,
    );
    if (!rows[0]) return null;
    return {
      id: rows[0].id,
      faultKind: rows[0].fault_kind,
      faultParams: rows[0].fault_params,
    };
  }

  // Worker observation upsert — one row per minute-bucket per exercise.
  async recordObservation(input: {
    exerciseId: string;
    bucketAt: string;
    fallbackProvider?: string;
    successRate: number;
    p95LatencyMs?: number;
    failoverRate?: number;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO chaos_observations
        (exercise_id, bucket_at, fallback_provider, success_rate, p95_latency_ms, failover_rate)
       VALUES ($1::uuid, $2::timestamptz, $3, $4, $5, $6)
       ON CONFLICT (exercise_id, bucket_at) DO UPDATE
         SET fallback_provider = EXCLUDED.fallback_provider,
             success_rate = EXCLUDED.success_rate,
             p95_latency_ms = EXCLUDED.p95_latency_ms,
             failover_rate = EXCLUDED.failover_rate`,
      input.exerciseId,
      input.bucketAt,
      input.fallbackProvider ?? null,
      input.successRate,
      input.p95LatencyMs ?? null,
      input.failoverRate ?? null,
    );
  }

  // ---------- Reads ------------------------------------------------------

  async list(tenantId: string, limit = 50): Promise<ChaosExercise[]> {
    type Row = RawExercise;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM chaos_exercises
       WHERE tenant_id = $1::uuid
       ORDER BY scheduled_start DESC LIMIT $2`,
      tenantId,
      Math.min(Math.max(limit, 1), 200),
    );
    return rows.map(toExercise);
  }

  async get(tenantId: string, id: string): Promise<ChaosExercise> {
    type Row = RawExercise;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM chaos_exercises WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('exercise not found');
    return toExercise(rows[0]);
  }

  async observations(exerciseId: string): Promise<ChaosObservation[]> {
    type Row = {
      bucket_at: Date;
      fallback_provider: string | null;
      success_rate: string;
      p95_latency_ms: number | null;
      failover_rate: string | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT bucket_at, fallback_provider, success_rate, p95_latency_ms, failover_rate
       FROM chaos_observations
       WHERE exercise_id = $1::uuid
       ORDER BY bucket_at ASC`,
      exerciseId,
    );
    return rows.map((r) => ({
      bucketAt: r.bucket_at.toISOString(),
      fallbackProvider: r.fallback_provider,
      successRate: Number(r.success_rate),
      p95LatencyMs: r.p95_latency_ms,
      failoverRate: r.failover_rate ? Number(r.failover_rate) : null,
    }));
  }
}

interface RawExercise {
  id: string;
  tenant_id: string;
  project_id: string | null;
  fault_kind: FaultKind;
  target_channel: string;
  target_provider: string;
  fault_params: Record<string, unknown>;
  scheduled_start: Date;
  scheduled_end: Date;
  actual_start: Date | null;
  actual_end: Date | null;
  status: ChaosExercise['status'];
  abort_reason: string | null;
  verdict: string | null;
  runbook_link: string | null;
  created_at: Date;
}

function toExercise(r: RawExercise): ChaosExercise {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    faultKind: r.fault_kind,
    targetChannel: r.target_channel,
    targetProvider: r.target_provider,
    faultParams: r.fault_params,
    scheduledStart: r.scheduled_start.toISOString(),
    scheduledEnd: r.scheduled_end.toISOString(),
    actualStart: r.actual_start?.toISOString() ?? null,
    actualEnd: r.actual_end?.toISOString() ?? null,
    status: r.status,
    abortReason: r.abort_reason,
    verdict: r.verdict,
    runbookLink: r.runbook_link,
    createdAt: r.created_at.toISOString(),
  };
}

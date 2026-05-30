// Conversion funnel tracking.
//
// Each funnel is an ordered list of steps. A run materializes the funnel
// over a (campaign, window) and produces per-step counts: of N entrants,
// X reached step 2, Y reached step 3, etc. Drop-off % between steps is
// computed at read time so the chart query is one SELECT.
//
// We don't pull events from the platform stream here — the assumption
// is that the marketing-events service (or analytics ClickHouse) already
// has them indexed. This service owns the funnel *definition* + the
// rolled-up *result* tables; the run worker fills the gap by issuing
// COUNT queries against the event store.
//
// The recompute is idempotent: re-running the same (funnel, window) just
// overwrites the existing results rows.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface FunnelStep {
  id: string;
  label: string;
  match: {
    event: string;
    linkUrlPrefix?: string;
    propertyEquals?: Record<string, unknown>;
  };
}

export interface ConversionFunnel {
  id: string;
  tenantId: string;
  projectId: string;
  name: string;
  description: string | null;
  steps: FunnelStep[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type RunState = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';

export interface FunnelRun {
  id: string;
  funnelId: string;
  campaignId: string | null;
  windowStart: string;
  windowEnd: string;
  state: RunState;
  entrants: number;
  triggeredBy: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface FunnelResult {
  stepIndex: number;
  stepId: string;
  reachedCount: number;
  dropoffPct: number;        // vs previous step
  cumulativeRetentionPct: number;
  medianTimeToStepMs: number | null;
}

@Injectable()
export class ConversionFunnelsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Funnel CRUD -------------------------------------------------

  async createFunnel(input: {
    tenantId: string;
    projectId: string;
    name: string;
    description?: string;
    steps: FunnelStep[];
    createdBy: string;
  }): Promise<ConversionFunnel> {
    validateSteps(input.steps);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO conversion_funnels
         (id, tenant_id, project_id, name, description, steps, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::jsonb, $7::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      input.description ?? null,
      JSON.stringify(input.steps),
      input.createdBy,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawFunnel[]>(
      `SELECT * FROM conversion_funnels WHERE id = $1::uuid`,
      id,
    );
    return toFunnel(row);
  }

  async list(input: { tenantId: string; projectId: string }): Promise<ConversionFunnel[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawFunnel[]>(
      `SELECT * FROM conversion_funnels
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      input.tenantId,
      input.projectId,
    );
    return rows.map(toFunnel);
  }

  async setEnabled(input: { tenantId: string; funnelId: string; enabled: boolean }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE conversion_funnels SET enabled = $3, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.funnelId,
      input.tenantId,
      input.enabled,
    );
    if (result === 0) throw new NotFoundException('funnel not found');
  }

  // ---------- Run lifecycle ----------------------------------------------

  async startRun(input: {
    tenantId: string;
    funnelId: string;
    campaignId?: string;
    windowStart: string;
    windowEnd: string;
    triggeredBy: string;
  }): Promise<FunnelRun> {
    const start = new Date(input.windowStart);
    const end = new Date(input.windowEnd);
    if (end <= start) throw new BadRequestException('windowEnd must be after windowStart');

    // Verify the funnel belongs to the tenant.
    const [funnel] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM conversion_funnels
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND enabled = TRUE`,
      input.funnelId,
      input.tenantId,
    );
    if (!funnel) throw new NotFoundException('funnel not found or disabled');

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO conversion_funnel_runs
         (id, funnel_id, campaign_id, window_start, window_end, triggered_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid)`,
      id,
      input.funnelId,
      input.campaignId ?? null,
      start,
      end,
      input.triggeredBy,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM conversion_funnel_runs WHERE id = $1::uuid`,
      id,
    );
    return toRun(row);
  }

  // Worker entrypoint. Picks one QUEUED run, computes results, marks
  // it COMPLETED. Multiple workers can call this concurrently.
  async processNextRun(): Promise<{ processed: boolean; runId: string | null }> {
    type WorkRow = { id: string; funnel_id: string; campaign_id: string | null; window_start: Date; window_end: Date };
    const claimed = await this.prisma.$queryRawUnsafe<WorkRow[]>(
      `UPDATE conversion_funnel_runs
       SET state = 'RUNNING', started_at = now()
       WHERE id = (
         SELECT id FROM conversion_funnel_runs
         WHERE state = 'QUEUED'
         ORDER BY created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, funnel_id, campaign_id, window_start, window_end`,
    );
    if (claimed.length === 0) return { processed: false, runId: null };
    const run = claimed[0];

    try {
      const [funnelRow] = await this.prisma.$queryRawUnsafe<RawFunnel[]>(
        `SELECT * FROM conversion_funnels WHERE id = $1::uuid`,
        run.funnel_id,
      );
      if (!funnelRow) throw new Error('funnel definition vanished');
      const steps = funnelRow.steps as FunnelStep[];

      // For each step in order, count recipients who reached at least
      // that step. The event store schema is opinionated; we approximate
      // by counting matching rows in `analytics_events`. Real production
      // wires ClickHouse here.
      const stepReachedCounts: number[] = [];
      const stepMedianMs: (number | null)[] = [];
      for (const step of steps) {
        const reached = await this.countReached({
          tenantId: funnelRow.tenant_id,
          projectId: funnelRow.project_id,
          campaignId: run.campaign_id,
          windowStart: run.window_start,
          windowEnd: run.window_end,
          step,
        });
        stepReachedCounts.push(reached);
        stepMedianMs.push(null);            // production fills via percentile_cont query
      }

      // First step's count is the entrant count.
      const entrants = stepReachedCounts[0] ?? 0;
      await this.prisma.$executeRawUnsafe(
        `UPDATE conversion_funnel_runs SET entrants = $2 WHERE id = $1::uuid`,
        run.id,
        entrants,
      );

      for (const [i, step] of steps.entries()) {
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO conversion_funnel_results
             (run_id, step_id, step_index, reached_count, median_time_to_step_ms)
           VALUES ($1::uuid, $2, $3, $4, $5)
           ON CONFLICT (run_id, step_index) DO UPDATE SET
             reached_count = EXCLUDED.reached_count,
             median_time_to_step_ms = EXCLUDED.median_time_to_step_ms`,
          run.id,
          step.id,
          i,
          stepReachedCounts[i] ?? 0,
          stepMedianMs[i],
        );
      }

      await this.prisma.$executeRawUnsafe(
        `UPDATE conversion_funnel_runs
         SET state = 'COMPLETED', completed_at = now()
         WHERE id = $1::uuid`,
        run.id,
      );
      return { processed: true, runId: run.id };
    } catch (err) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE conversion_funnel_runs
         SET state = 'FAILED', completed_at = now(), error_message = $2
         WHERE id = $1::uuid`,
        run.id,
        (err as Error).message?.slice(0, 1000) ?? 'unknown',
      );
      return { processed: true, runId: run.id };
    }
  }

  // ---------- Read --------------------------------------------------------

  async runResults(runId: string): Promise<FunnelResult[]> {
    type Row = {
      step_id: string;
      step_index: number;
      reached_count: bigint | number;
      median_time_to_step_ms: bigint | number | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT step_id, step_index, reached_count, median_time_to_step_ms
       FROM conversion_funnel_results
       WHERE run_id = $1::uuid
       ORDER BY step_index ASC`,
      runId,
    );
    if (rows.length === 0) return [];
    const entrants = Number(rows[0].reached_count) || 1;
    return rows.map((r, idx) => {
      const reached = Number(r.reached_count);
      const prevReached = idx === 0 ? reached : Number(rows[idx - 1].reached_count);
      const dropoffPct = prevReached === 0 ? 0 : ((prevReached - reached) / prevReached) * 100;
      return {
        stepIndex: r.step_index,
        stepId: r.step_id,
        reachedCount: reached,
        dropoffPct,
        cumulativeRetentionPct: (reached / entrants) * 100,
        medianTimeToStepMs: r.median_time_to_step_ms === null ? null : Number(r.median_time_to_step_ms),
      };
    });
  }

  async listRuns(funnelId: string): Promise<FunnelRun[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM conversion_funnel_runs
       WHERE funnel_id = $1::uuid
       ORDER BY created_at DESC
       LIMIT 100`,
      funnelId,
    );
    return rows.map(toRun);
  }

  // ---------- Internals ---------------------------------------------------

  private async countReached(input: {
    tenantId: string;
    projectId: string;
    campaignId: string | null;
    windowStart: Date;
    windowEnd: Date;
    step: FunnelStep;
  }): Promise<number> {
    const params: unknown[] = [
      input.tenantId,
      input.projectId,
      input.windowStart,
      input.windowEnd,
      input.step.match.event,
    ];
    let campaignFilter = '';
    if (input.campaignId) {
      params.push(input.campaignId);
      campaignFilter = `AND campaign_id = $${params.length}::uuid`;
    }
    let linkFilter = '';
    if (input.step.match.linkUrlPrefix) {
      params.push(`${input.step.match.linkUrlPrefix}%`);
      linkFilter = `AND link_url LIKE $${params.length}`;
    }
    type Row = { count: bigint };
    const rows = await this.prisma
      .$queryRawUnsafe<Row[]>(
        `SELECT COUNT(DISTINCT recipient_id)::bigint AS count
         FROM analytics_events
         WHERE tenant_id = $1::uuid
           AND project_id = $2::uuid
           AND occurred_at >= $3::timestamptz
           AND occurred_at <= $4::timestamptz
           AND event = $5
           ${campaignFilter}
           ${linkFilter}`,
        ...params,
      )
      .catch(() => [] as Row[]);
    return Number(rows[0]?.count ?? 0);
  }
}

function validateSteps(steps: FunnelStep[]): void {
  if (!Array.isArray(steps) || steps.length < 2) {
    throw new BadRequestException('funnel must have at least 2 steps');
  }
  const ids = new Set<string>();
  for (const s of steps) {
    if (!s.id || !s.label || !s.match?.event) {
      throw new BadRequestException('every step needs id, label, match.event');
    }
    if (ids.has(s.id)) throw new BadRequestException(`duplicate step id "${s.id}"`);
    ids.add(s.id);
  }
}

interface RawFunnel {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  description: string | null;
  steps: unknown;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

interface RawRun {
  id: string;
  funnel_id: string;
  campaign_id: string | null;
  window_start: Date;
  window_end: Date;
  state: RunState;
  entrants: bigint | number;
  triggered_by: string | null;
  error_message: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

function toFunnel(r: RawFunnel): ConversionFunnel {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    name: r.name,
    description: r.description,
    steps: r.steps as FunnelStep[],
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toRun(r: RawRun): FunnelRun {
  return {
    id: r.id,
    funnelId: r.funnel_id,
    campaignId: r.campaign_id,
    windowStart: r.window_start.toISOString(),
    windowEnd: r.window_end.toISOString(),
    state: r.state,
    entrants: Number(r.entrants),
    triggeredBy: r.triggered_by,
    errorMessage: r.error_message,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

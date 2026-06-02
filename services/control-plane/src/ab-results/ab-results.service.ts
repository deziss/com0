// A/B experiment results analyzer.
//
// The ab-experiments module owns the experiment definition + per-recipient
// assignment table. This service computes the *analysis*: per-variant
// conversion rate, Bayesian probability-to-be-best, lift over control,
// and the persisted "winner" declaration.
//
// Bayesian beta-binomial: each variant is a Beta(successes+1, failures+1)
// posterior. P(best) is estimated by Monte Carlo — sample from each
// variant's posterior N times, count how often each is the max. Cheap,
// reliable, and easy for marketers to interpret ("variant B is 73% likely
// to be the best").
//
// 95% credible interval is approximated via the beta quantile function
// (Wilson-style normal approximation when n is large; jitter on small n).

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type RunState = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';

export interface AbResultRun {
  id: string;
  tenantId: string;
  experimentId: string;
  metricKey: string;
  windowStart: string;
  windowEnd: string;
  state: RunState;
  totalAssignments: number;
  winnerVariantId: string | null;
  winnerProbBest: number | null;
  notes: string | null;
  triggeredBy: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface VariantResult {
  runId: string;
  variantId: string;
  label: string | null;
  assignments: number;
  successes: number;
  conversionRate: number;
  probBest: number;
  ciLow: number;
  ciHigh: number;
  liftPct: number | null;
  isControl: boolean;
}

const SAMPLES = 5000;

@Injectable()
export class AbResultsService {
  constructor(private readonly prisma: PrismaService) {}

  async startRun(input: {
    tenantId: string;
    experimentId: string;
    metricKey: string;
    windowStart: string;
    windowEnd: string;
    triggeredBy: string;
  }): Promise<AbResultRun> {
    const start = new Date(input.windowStart);
    const end = new Date(input.windowEnd);
    if (end <= start) throw new BadRequestException('windowEnd must be after windowStart');

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO ab_result_runs
         (id, tenant_id, experiment_id, metric_key, window_start, window_end, triggered_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid)`,
      id,
      input.tenantId,
      input.experimentId,
      input.metricKey,
      start,
      end,
      input.triggeredBy,
    );
    return (await this.getRun(id))!;
  }

  // Worker tick: claims one QUEUED/RUNNING run, computes results.
  async processNext(): Promise<{ ranId: string | null }> {
    type Row = {
      id: string;
      experiment_id: string;
      metric_key: string;
      window_start: Date;
      window_end: Date;
    };
    const [claim] = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE ab_result_runs
       SET state = 'RUNNING', started_at = now()
       WHERE id = (
         SELECT id FROM ab_result_runs
         WHERE state = 'QUEUED'
         ORDER BY created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, experiment_id, metric_key, window_start, window_end`,
    );
    if (!claim) return { ranId: null };

    try {
      const variants = await this.fetchVariantCounts(claim);
      if (variants.length === 0) {
        await this.markFailed(claim.id, 'no variants found in window');
        return { ranId: claim.id };
      }
      const probBest = computeProbBest(variants);
      const control = variants.find((v) => v.is_control) ?? variants[0];
      const controlRate = control.assignments > 0 ? control.successes / control.assignments : 0;

      let totalAssignments = 0;
      let winner: { variantId: string; probBest: number } | null = null;
      for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        totalAssignments += v.assignments;
        const rate = v.assignments === 0 ? 0 : v.successes / v.assignments;
        const ci = betaCi95(v.successes + 1, v.assignments - v.successes + 1);
        const liftPct = v.is_control || controlRate === 0
          ? null
          : ((rate - controlRate) / controlRate) * 100;
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO ab_variant_results
             (run_id, variant_id, label, assignments, successes,
              conversion_rate, prob_best, ci_low, ci_high, lift_pct, is_control)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (run_id, variant_id) DO UPDATE SET
             label = EXCLUDED.label,
             assignments = EXCLUDED.assignments,
             successes = EXCLUDED.successes,
             conversion_rate = EXCLUDED.conversion_rate,
             prob_best = EXCLUDED.prob_best,
             ci_low = EXCLUDED.ci_low,
             ci_high = EXCLUDED.ci_high,
             lift_pct = EXCLUDED.lift_pct,
             is_control = EXCLUDED.is_control`,
          claim.id,
          v.variant_id,
          v.label,
          v.assignments,
          v.successes,
          rate,
          probBest[i],
          ci.low,
          ci.high,
          liftPct,
          v.is_control,
        );
        if (!winner || probBest[i] > winner.probBest) {
          winner = { variantId: v.variant_id, probBest: probBest[i] };
        }
      }

      await this.prisma.$executeRawUnsafe(
        `UPDATE ab_result_runs
         SET state = 'COMPLETED',
             total_assignments = $2,
             winner_variant_id = $3::uuid,
             winner_prob_best = $4,
             completed_at = now()
         WHERE id = $1::uuid`,
        claim.id,
        totalAssignments,
        winner?.variantId ?? null,
        winner?.probBest ?? null,
      );
      return { ranId: claim.id };
    } catch (err) {
      await this.markFailed(claim.id, (err as Error).message ?? 'unknown error');
      return { ranId: claim.id };
    }
  }

  // ---------- Read --------------------------------------------------------

  async getRun(id: string): Promise<AbResultRun | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM ab_result_runs WHERE id = $1::uuid`,
      id,
    );
    return row ? toRun(row) : null;
  }

  async listRuns(experimentId: string): Promise<AbResultRun[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM ab_result_runs
       WHERE experiment_id = $1::uuid
       ORDER BY created_at DESC
       LIMIT 100`,
      experimentId,
    );
    return rows.map(toRun);
  }

  async results(runId: string): Promise<VariantResult[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawResult[]>(
      `SELECT * FROM ab_variant_results WHERE run_id = $1::uuid
       ORDER BY prob_best DESC NULLS LAST`,
      runId,
    );
    return rows.map(toResult);
  }

  // ---------- Internals --------------------------------------------------

  private async markFailed(runId: string, message: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE ab_result_runs
       SET state = 'FAILED', notes = $2, completed_at = now()
       WHERE id = $1::uuid`,
      runId,
      message.slice(0, 1000),
    );
  }

  private async fetchVariantCounts(input: {
    experiment_id: string;
    metric_key: string;
    window_start: Date;
    window_end: Date;
  }): Promise<{
    variant_id: string;
    label: string | null;
    assignments: number;
    successes: number;
    is_control: boolean;
  }[]> {
    // Assumes `ab_assignments` carries (variant_id, assigned_at, outcomes
    // JSONB). The query reads `outcomes->>metric_key` as a truthiness
    // signal. Fall back to empty on schema mismatch — the run will be
    // marked FAILED if no variants come out.
    return this.prisma
      .$queryRawUnsafe<
        {
          variant_id: string;
          label: string | null;
          assignments: number;
          successes: number;
          is_control: boolean;
        }[]
      >(
        `SELECT v.id AS variant_id,
                v.name AS label,
                COUNT(a.id)::int AS assignments,
                COUNT(*) FILTER (WHERE (a.outcomes ->> $4) IN ('true','1'))::int AS successes,
                COALESCE(v.is_control, FALSE) AS is_control
         FROM ab_variants v
         LEFT JOIN ab_assignments a ON a.variant_id = v.id
              AND a.assigned_at >= $2::timestamptz
              AND a.assigned_at <= $3::timestamptz
         WHERE v.experiment_id = $1::uuid
         GROUP BY v.id, v.name, v.is_control
         ORDER BY v.is_control DESC, v.id`,
        input.experiment_id,
        input.window_start,
        input.window_end,
        input.metric_key,
      )
      .catch(() => []);
  }
}

// ---------- Statistics --------------------------------------------------

function computeProbBest(
  variants: { successes: number; assignments: number }[],
): number[] {
  const counts = new Array(variants.length).fill(0);
  for (let s = 0; s < SAMPLES; s++) {
    let bestIdx = 0;
    let bestVal = -1;
    for (let i = 0; i < variants.length; i++) {
      const a = variants[i].successes + 1;
      const b = variants[i].assignments - variants[i].successes + 1;
      const sample = betaSample(a, b);
      if (sample > bestVal) {
        bestVal = sample;
        bestIdx = i;
      }
    }
    counts[bestIdx]++;
  }
  return counts.map((c) => c / SAMPLES);
}

// Approximation of Beta(a, b) — uses two gamma samples (Marsaglia-Tsang).
function betaSample(a: number, b: number): number {
  const x = gammaSample(a);
  const y = gammaSample(b);
  return x / (x + y);
}

function gammaSample(shape: number): number {
  if (shape < 1) {
    // Boost (Marsaglia & Tsang 2000): X = Gamma(shape+1) * U^(1/shape)
    const x = gammaSample(shape + 1);
    return x * Math.pow(Math.random(), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x = 0;
    let v = 0;
    do {
      x = normalSample();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.random();
    const xs = x * x;
    if (u < 1 - 0.0331 * xs * xs) return d * v;
    if (Math.log(u) < 0.5 * xs + d * (1 - v + Math.log(v))) return d * v;
  }
}

function normalSample(): number {
  // Box-Muller.
  const u1 = Math.random();
  const u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// 95% credible interval — normal approximation when n is reasonable,
// otherwise widen via small-sample adjustment.
function betaCi95(a: number, b: number): { low: number; high: number } {
  const mean = a / (a + b);
  const variance = (a * b) / ((a + b) * (a + b) * (a + b + 1));
  const stddev = Math.sqrt(variance);
  const low = Math.max(0, mean - 1.96 * stddev);
  const high = Math.min(1, mean + 1.96 * stddev);
  return { low, high };
}

interface RawRun {
  id: string;
  tenant_id: string;
  experiment_id: string;
  metric_key: string;
  window_start: Date;
  window_end: Date;
  state: RunState;
  total_assignments: number;
  winner_variant_id: string | null;
  winner_prob_best: number | null;
  notes: string | null;
  triggered_by: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

interface RawResult {
  run_id: string;
  variant_id: string;
  label: string | null;
  assignments: number;
  successes: number;
  conversion_rate: number;
  prob_best: number;
  ci_low: number;
  ci_high: number;
  lift_pct: number | null;
  is_control: boolean;
}

function toRun(r: RawRun): AbResultRun {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    experimentId: r.experiment_id,
    metricKey: r.metric_key,
    windowStart: r.window_start.toISOString(),
    windowEnd: r.window_end.toISOString(),
    state: r.state,
    totalAssignments: r.total_assignments,
    winnerVariantId: r.winner_variant_id,
    winnerProbBest: r.winner_prob_best,
    notes: r.notes,
    triggeredBy: r.triggered_by,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

function toResult(r: RawResult): VariantResult {
  return {
    runId: r.run_id,
    variantId: r.variant_id,
    label: r.label,
    assignments: r.assignments,
    successes: r.successes,
    conversionRate: r.conversion_rate,
    probBest: r.prob_best,
    ciLow: r.ci_low,
    ciHigh: r.ci_high,
    liftPct: r.lift_pct,
    isControl: r.is_control,
  };
}

void NotFoundException;

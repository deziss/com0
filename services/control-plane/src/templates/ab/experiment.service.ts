// Template experiments — A/B (or A/B/C/...) testing for outbound templates.
//
// The send pipeline picks an arm via a per-recipient stable hash:
//
//   bucket = sha256(experimentId || recipientIdentifier).readUInt32BE(0) % 100
//
// then walks the arm weights cumulatively. Same recipient always lands on
// the same arm — important for ongoing campaigns where bouncing a contact
// between variants would muddy the metrics.
//
// Counters live denormalized on the arm rows; an analyzer cron updates
// them by reading new MessageEvent rows since `last_rollup_at`. The
// Bayesian "probability of being best" is computed in TypeScript here
// using a Monte-Carlo sample — fast at the typical 2-4 arm shape and
// avoids a Python sidecar for what's a few lines of math.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../common/prisma.service.js';

const SAMPLES = 5000;

interface ArmRow {
  id: string;
  experiment_id: string;
  version_id: string;
  label: string;
  weight: number;
  sent_count: bigint;
  delivered_count: bigint;
  read_count: bigint;
  clicked_count: bigint;
  failed_count: bigint;
  prob_best: number;
}

interface ExperimentRow {
  id: string;
  template_id: string;
  status: 'DRAFT' | 'RUNNING' | 'PAUSED' | 'DECIDED' | 'ARCHIVED';
  goal_metric: 'DELIVERED' | 'READ' | 'CLICKED' | 'REPLIED';
  min_samples_per_arm: number;
  winner_threshold: number;
  winner_version_id: string | null;
  started_at: Date | null;
  decided_at: Date | null;
}

@Injectable()
export class ExperimentService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------------- CRUD ----------------

  async get(tenantId: string, projectId: string, templateId: string) {
    const exps = await this.prisma.$queryRawUnsafe<ExperimentRow[]>(
      `SELECT id, template_id, status, goal_metric, min_samples_per_arm,
              winner_threshold, winner_version_id, started_at, decided_at
       FROM   template_experiments
       WHERE  tenant_id = $1 AND project_id = $2 AND template_id = $3
       LIMIT  1`,
      tenantId,
      projectId,
      templateId,
    );
    if (exps.length === 0) return null;
    const exp = exps[0]!;

    const arms = await this.prisma.$queryRawUnsafe<ArmRow[]>(
      `SELECT id, experiment_id, version_id, label, weight,
              sent_count, delivered_count, read_count, clicked_count,
              failed_count, prob_best
       FROM   template_experiment_arms
       WHERE  experiment_id = $1
       ORDER  BY label ASC`,
      exp.id,
    );
    return { ...exp, arms };
  }

  async create(
    tenantId: string,
    projectId: string,
    templateId: string,
    input: {
      arms: Array<{ versionId: string; label: string; weight: number }>;
      goalMetric?: 'DELIVERED' | 'READ' | 'CLICKED';
      minSamplesPerArm?: number;
      winnerThreshold?: number;
    },
  ) {
    if (input.arms.length < 2) {
      throw new BadRequestException('experiment requires at least 2 arms');
    }
    const totalWeight = input.arms.reduce((s, a) => s + a.weight, 0);
    if (totalWeight !== 100) {
      throw new BadRequestException(`arm weights must sum to 100 (got ${totalWeight})`);
    }
    const labels = new Set(input.arms.map((a) => a.label));
    if (labels.size !== input.arms.length) {
      throw new BadRequestException('arm labels must be unique');
    }
    const versions = new Set(input.arms.map((a) => a.versionId));
    if (versions.size !== input.arms.length) {
      throw new BadRequestException('arm versions must be unique');
    }

    return this.prisma.$transaction(async (tx) => {
      // Replace any existing experiment — only one per template at a time.
      const ids = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO template_experiments
           (tenant_id, project_id, template_id, status, goal_metric,
            min_samples_per_arm, winner_threshold)
         VALUES ($1, $2, $3, 'RUNNING', $4, $5, $6)
         ON CONFLICT (template_id) DO UPDATE
           SET    status = 'RUNNING',
                  goal_metric = EXCLUDED.goal_metric,
                  min_samples_per_arm = EXCLUDED.min_samples_per_arm,
                  winner_threshold = EXCLUDED.winner_threshold,
                  started_at = NOW(),
                  decided_at = NULL,
                  winner_version_id = NULL,
                  updated_at = NOW()
         RETURNING id`,
        tenantId,
        projectId,
        templateId,
        input.goalMetric ?? 'DELIVERED',
        input.minSamplesPerArm ?? 200,
        input.winnerThreshold ?? 0.95,
      );
      const expId = ids[0]?.id;
      if (!expId) throw new Error('experiment upsert failed');

      // Wipe + reinsert arms. Restarting an experiment with new arms
      // rolls the counters back to zero on purpose — comparing across
      // changed variants is meaningless.
      await tx.$executeRawUnsafe(
        `DELETE FROM template_experiment_arms WHERE experiment_id = $1`,
        expId,
      );
      for (const arm of input.arms) {
        await tx.$executeRawUnsafe(
          `INSERT INTO template_experiment_arms
             (experiment_id, version_id, label, weight)
           VALUES ($1, $2, $3, $4)`,
          expId,
          arm.versionId,
          arm.label,
          arm.weight,
        );
      }
      // Stamp started_at on the experiment row if this was a fresh insert.
      await tx.$executeRawUnsafe(
        `UPDATE template_experiments SET started_at = COALESCE(started_at, NOW()) WHERE id = $1`,
        expId,
      );
      return this.get(tenantId, projectId, templateId);
    });
  }

  async transition(
    tenantId: string,
    projectId: string,
    templateId: string,
    next: 'PAUSED' | 'RUNNING' | 'ARCHIVED',
  ) {
    const exp = await this.get(tenantId, projectId, templateId);
    if (!exp) throw new NotFoundException('experiment not found');
    await this.prisma.$executeRawUnsafe(
      `UPDATE template_experiments SET status = $2, updated_at = NOW() WHERE id = $1`,
      exp.id,
      next,
    );
    return { ...exp, status: next };
  }

  /**
   * Manually pick a winner — flips the experiment to DECIDED and points
   * the parent template's `activeVersionId` at the winning arm. Used
   * when an operator wants to call it before the analyzer hits the
   * winner_threshold (e.g. one arm is clearly catastrophically bad and
   * we don't want to keep spending traffic to confirm).
   */
  async pickWinner(
    tenantId: string,
    projectId: string,
    templateId: string,
    armId: string,
  ) {
    const exp = await this.get(tenantId, projectId, templateId);
    if (!exp) throw new NotFoundException('experiment not found');
    const arm = exp.arms.find((a) => a.id === armId);
    if (!arm) throw new NotFoundException('arm not found in experiment');

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `UPDATE template_experiments
         SET    status = 'DECIDED', decided_at = NOW(), winner_version_id = $2, updated_at = NOW()
         WHERE  id = $1`,
        exp.id,
        arm.version_id,
      );
      await tx.$executeRawUnsafe(
        `UPDATE message_templates SET active_version_id = $2, updated_at = now() WHERE id = $1`,
        templateId,
        arm.version_id,
      );
      return { decidedArmId: arm.id, activatedVersionId: arm.version_id };
    });
  }

  // ---------------- Send-time helpers ----------------

  /**
   * For the dispatcher: given a recipient identifier, pick an arm if a
   * RUNNING experiment exists. Returns the version id to render.
   */
  async pickArm(templateId: string, recipientIdentifier: string): Promise<string | null> {
    const rows = await this.prisma.$queryRawUnsafe<ArmRow[]>(
      `SELECT a.id, a.experiment_id, a.version_id, a.label, a.weight,
              a.sent_count, a.delivered_count, a.read_count, a.clicked_count,
              a.failed_count, a.prob_best
       FROM   template_experiment_arms a
       JOIN   template_experiments e ON e.id = a.experiment_id
       WHERE  e.template_id = $1 AND e.status = 'RUNNING'
       ORDER  BY a.label ASC`,
      templateId,
    );
    if (rows.length === 0) return null;

    // Stable hash → 0..99 bucket. Same identifier always maps to the same
    // arm so an existing recipient stays in their cohort across sends.
    const buf = createHash('sha256')
      .update(rows[0]!.experiment_id)
      .update(recipientIdentifier)
      .digest();
    const bucket = buf.readUInt32BE(0) % 100;

    let cumulative = 0;
    for (const arm of rows) {
      cumulative += arm.weight;
      if (bucket < cumulative) return arm.version_id;
    }
    return rows[rows.length - 1]!.version_id;
  }

  /**
   * Recompute Bayesian posteriors + flip to DECIDED if any arm crosses
   * the winner_threshold. Run from a cron (every 5–15 min in prod).
   */
  async analyze(experimentId: string): Promise<{ decided: boolean; winnerVersionId?: string }> {
    const expRows = await this.prisma.$queryRawUnsafe<ExperimentRow[]>(
      `SELECT id, template_id, status, goal_metric, min_samples_per_arm,
              winner_threshold, winner_version_id, started_at, decided_at
       FROM   template_experiments
       WHERE  id = $1 AND status = 'RUNNING'`,
      experimentId,
    );
    if (expRows.length === 0) return { decided: false };
    const exp = expRows[0]!;

    const arms = await this.prisma.$queryRawUnsafe<ArmRow[]>(
      `SELECT id, experiment_id, version_id, label, weight,
              sent_count, delivered_count, read_count, clicked_count,
              failed_count, prob_best
       FROM   template_experiment_arms
       WHERE  experiment_id = $1`,
      experimentId,
    );

    // Gate on min sample size — Bayesian posteriors with N<200 successes
    // produce wide intervals and you'd be calling races in noise.
    const undersampled = arms.some((a) => Number(a.sent_count) < exp.min_samples_per_arm);
    if (undersampled) return { decided: false };

    // Successes per arm depend on the goal metric.
    const successCol = goalSuccessKey(exp.goal_metric);
    const samples = arms.map((a) => ({
      arm: a,
      successes: Number(a[successCol]),
      failures: Number(a.sent_count) - Number(a[successCol]),
    }));

    const probBest = monteCarloProbBest(samples.map((s) => ({ a: s.successes + 1, b: s.failures + 1 })));

    // Persist posteriors.
    await Promise.all(
      arms.map((a, i) =>
        this.prisma.$executeRawUnsafe(
          `UPDATE template_experiment_arms SET prob_best = $2 WHERE id = $1`,
          a.id,
          probBest[i],
        ),
      ),
    );

    const winningIdx = probBest.indexOf(Math.max(...probBest));
    const winningArm = arms[winningIdx]!;
    if (probBest[winningIdx]! >= exp.winner_threshold) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE template_experiments
         SET    status = 'DECIDED', decided_at = NOW(),
                winner_version_id = $2, updated_at = NOW()
         WHERE  id = $1`,
        exp.id,
        winningArm.version_id,
      );
      await this.prisma.$executeRawUnsafe(
        `UPDATE message_templates SET active_version_id = $2, updated_at = now() WHERE id = $1`,
        exp.template_id,
        winningArm.version_id,
      );
      return { decided: true, winnerVersionId: winningArm.version_id };
    }
    return { decided: false };
  }
}

function goalSuccessKey(
  goal: ExperimentRow['goal_metric'],
): 'delivered_count' | 'read_count' | 'clicked_count' {
  switch (goal) {
    case 'READ':
      return 'read_count';
    case 'CLICKED':
      return 'clicked_count';
    case 'REPLIED':
      // We don't track replies as a separate counter yet; treat as clicks.
      return 'clicked_count';
    case 'DELIVERED':
    default:
      return 'delivered_count';
  }
}

/**
 * Monte-Carlo P(arm i is best) — sample SAMPLES draws from each arm's
 * Beta posterior, count how often each arm wins. Cheap at our typical
 * 2-4 arm shape; closed-form alternatives exist but are noisier to
 * implement correctly across edge cases (one arm has N=0 successes).
 */
function monteCarloProbBest(arms: Array<{ a: number; b: number }>): number[] {
  const wins = new Array(arms.length).fill(0);
  for (let s = 0; s < SAMPLES; s++) {
    let bestIdx = 0;
    let bestVal = -1;
    for (let i = 0; i < arms.length; i++) {
      const draw = sampleBeta(arms[i]!.a, arms[i]!.b);
      if (draw > bestVal) {
        bestVal = draw;
        bestIdx = i;
      }
    }
    wins[bestIdx]++;
  }
  return wins.map((w) => w / SAMPLES);
}

/**
 * Sample from Beta(a, b) via the gamma/gamma method. Acceptable
 * accuracy for our threshold compare; we don't need scipy-grade.
 */
function sampleBeta(a: number, b: number): number {
  const x = sampleGamma(a);
  const y = sampleGamma(b);
  return x / (x + y);
}

/**
 * Marsaglia-Tsang gamma sampler. Works for any a > 0; we only ever pass
 * integers ≥ 1 here so the standard implementation is fine.
 */
function sampleGamma(shape: number): number {
  if (shape < 1) {
    // Boost shape and rescale on the way out (Marsaglia's tail trick).
    const u = Math.random();
    return sampleGamma(shape + 1) * u ** (1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (true) {
    let x: number;
    let v: number;
    do {
      x = randNormal();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.random();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** Box-Muller transform — one normal draw per call. */
function randNormal(): number {
  const u = 1 - Math.random();
  const v = 1 - Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

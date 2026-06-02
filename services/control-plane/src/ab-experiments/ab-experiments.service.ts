import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type ExperimentStatus = 'DRAFT' | 'RUNNING' | 'PAUSED' | 'CONCLUDED' | 'ARCHIVED';
export type PrimaryMetric =
  | 'open_rate'
  | 'click_rate'
  | 'conversion_rate'
  | 'unsubscribe_rate'
  | 'reply_rate'
  | 'revenue_per_message';

interface CreateExperimentInput {
  tenantId: string;
  projectId: string;
  name: string;
  description?: string;
  channel: string;
  primaryMetric?: PrimaryMetric;
  winThreshold?: number;
  minSample?: number;
  trafficPct?: number;
}

interface AddVariantInput {
  experimentId: string;
  name: string;
  templateId?: string;
  trafficShare: number;
  isControl?: boolean;
}

interface RecordResultInput {
  variantId: string;
  sends?: number;
  deliveries?: number;
  opens?: number;
  clicks?: number;
  conversions?: number;
  unsubscribes?: number;
  revenueCents?: number;
}

interface Row { [key: string]: unknown }

@Injectable()
export class AbExperimentsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Experiments --------------------------------------------------

  listExperiments(tenantId: string, projectId: string, status?: ExperimentStatus) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT e.*, v.name AS winner_name
         FROM ab_experiments e
         LEFT JOIN ab_variants v ON v.id = e.winner_variant_id
         WHERE e.tenant_id = $1::uuid AND e.project_id = $2::uuid AND e.status::text = $3
         ORDER BY e.created_at DESC`,
        tenantId, projectId, status,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT e.*, v.name AS winner_name
       FROM ab_experiments e
       LEFT JOIN ab_variants v ON v.id = e.winner_variant_id
       WHERE e.tenant_id = $1::uuid AND e.project_id = $2::uuid
       ORDER BY e.created_at DESC`,
      tenantId, projectId,
    );
  }

  async getExperiment(tenantId: string, id: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT e.*, v.name AS winner_name
       FROM ab_experiments e
       LEFT JOIN ab_variants v ON v.id = e.winner_variant_id
       WHERE e.id = $1::uuid AND e.tenant_id = $2::uuid`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Experiment not found');
    return rows[0];
  }

  async createExperiment(input: CreateExperimentInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO ab_experiments
         (tenant_id, project_id, name, description, channel,
          primary_metric, win_threshold, min_sample, traffic_pct)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      input.name,
      input.description ?? null,
      input.channel,
      input.primaryMetric ?? 'click_rate',
      input.winThreshold ?? 0.95,
      input.minSample ?? 100,
      input.trafficPct ?? 100,
    );
    return rows[0];
  }

  async start(tenantId: string, id: string) {
    const exp = await this.getExperiment(tenantId, id);
    if (!['DRAFT', 'PAUSED'].includes(exp['status'] as string)) {
      throw new BadRequestException('Only DRAFT or PAUSED experiments can be started');
    }
    const variants = await this.listVariants(id);
    if (variants.length < 2) {
      throw new BadRequestException('At least 2 variants required to start an experiment');
    }
    const totalShare = variants.reduce((s, v) => s + Number(v['traffic_share']), 0);
    if (Math.abs(totalShare - 100) > 0.1) {
      throw new BadRequestException('Variant traffic_share values must sum to 100');
    }
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE ab_experiments
       SET status = 'RUNNING', started_at = COALESCE(started_at, now()),
           updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid RETURNING *`,
      id, tenantId,
    );
    return rows[0];
  }

  async pause(tenantId: string, id: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE ab_experiments
       SET status = 'PAUSED', updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND status::text = 'RUNNING'
       RETURNING *`,
      id, tenantId,
    );
    if (!rows.length) throw new BadRequestException('Experiment is not RUNNING');
    return rows[0];
  }

  async conclude(tenantId: string, id: string, winnerVariantId?: string) {
    const exp = await this.getExperiment(tenantId, id);
    if (!['RUNNING', 'PAUSED'].includes(exp['status'] as string)) {
      throw new BadRequestException('Only RUNNING or PAUSED experiments can be concluded');
    }

    let winnerId = winnerVariantId;
    if (!winnerId) {
      // Auto-pick: highest win_probability that meets threshold
      const variants = await this.listVariants(id);
      const threshold = Number(exp['win_threshold']);
      const winner = variants
        .filter((v) => Number(v['win_probability'] ?? 0) >= threshold)
        .sort((a, b) => Number(b['win_probability']) - Number(a['win_probability']))[0];
      if (winner) winnerId = winner['id'] as string;
    }

    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE ab_experiments
       SET status = 'CONCLUDED', concluded_at = now(),
           winner_variant_id = $3::uuid, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid RETURNING *`,
      id, tenantId, winnerId ?? null,
    );
    return rows[0];
  }

  // ---------- Variants -----------------------------------------------------

  listVariants(experimentId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM ab_variants WHERE experiment_id = $1::uuid ORDER BY created_at`,
      experimentId,
    );
  }

  async addVariant(input: AddVariantInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO ab_variants
         (experiment_id, name, template_id, traffic_share, is_control)
       VALUES ($1::uuid,$2,$3::uuid,$4,$5)
       RETURNING *`,
      input.experimentId,
      input.name,
      input.templateId ?? null,
      input.trafficShare,
      input.isControl ?? false,
    );
    return rows[0];
  }

  // ---------- Result ingestion (called by messaging/analytics workers) ------

  async recordResult(input: RecordResultInput) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE ab_variants SET
         sends         = sends         + $2,
         deliveries    = deliveries    + $3,
         opens         = opens         + $4,
         clicks        = clicks        + $5,
         conversions   = conversions   + $6,
         unsubscribes  = unsubscribes  + $7,
         revenue_cents = revenue_cents + $8
       WHERE id = $1::uuid`,
      input.variantId,
      input.sends ?? 0,
      input.deliveries ?? 0,
      input.opens ?? 0,
      input.clicks ?? 0,
      input.conversions ?? 0,
      input.unsubscribes ?? 0,
      input.revenueCents ?? 0,
    );
    await this.recomputeWinProbabilities(input.variantId);
  }

  // ---------- Enrollment ---------------------------------------------------

  async enroll(experimentId: string, contactId: string): Promise<{ variantId: string }> {
    const existing = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT variant_id FROM ab_enrollments
       WHERE experiment_id = $1::uuid AND contact_id = $2::uuid`,
      experimentId, contactId,
    );
    if (existing.length) return { variantId: existing[0]['variant_id'] as string };

    const variants = await this.listVariants(experimentId);
    if (!variants.length) throw new BadRequestException('No variants configured');

    // Hash contact_id to pick a bucket deterministically
    const hash = Buffer.from(contactId.replace(/-/g, ''), 'hex');
    const bucket = hash.readUInt32BE(0) % 100;
    let cumulative = 0;
    let chosen = variants[variants.length - 1];
    for (const v of variants) {
      cumulative += Number(v['traffic_share']);
      if (bucket < cumulative) { chosen = v; break; }
    }

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO ab_enrollments (experiment_id, variant_id, contact_id)
       VALUES ($1::uuid,$2::uuid,$3::uuid)
       ON CONFLICT (experiment_id, contact_id) DO NOTHING`,
      experimentId, chosen['id'], contactId,
    );
    return { variantId: chosen['id'] as string };
  }

  // ---------- Bayesian win-probability recomputation -----------------------

  private async recomputeWinProbabilities(anyVariantId: string) {
    // Get experiment from variant
    const expRows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT e.* FROM ab_experiments e
       JOIN ab_variants v ON v.experiment_id = e.id
       WHERE v.id = $1::uuid`,
      anyVariantId,
    );
    if (!expRows.length) return;
    const exp = expRows[0];
    const variants = await this.listVariants(exp['id'] as string);

    // Compute rate per variant for the primary metric
    const metric = exp['primary_metric'] as string;
    const numeratorField: Record<string, string> = {
      open_rate: 'opens',
      click_rate: 'clicks',
      conversion_rate: 'conversions',
      unsubscribe_rate: 'unsubscribes',
      reply_rate: 'clicks',
      revenue_per_message: 'clicks',
    };
    const num = numeratorField[metric] ?? 'clicks';

    // Simple Bayesian approximation using Beta(1+successes, 1+failures)
    // Win probability via Monte-Carlo is overkill here; use closed-form
    // pairwise comparison for 2 variants, approximation for >2.
    const total = variants.length;
    if (total < 2) return;

    for (const v of variants) {
      const successes = Number(v[num] ?? 0);
      const trials = Number(v['deliveries'] ?? 0);
      const failures = Math.max(0, trials - successes);
      // Beta mean = (alpha)/(alpha+beta) where alpha=successes+1, beta=failures+1
      // Win probability: compare against all others via mean rank
      const alphaSelf = successes + 1;
      const betaSelf = failures + 1;
      const meanSelf = alphaSelf / (alphaSelf + betaSelf);

      let winProb = 1.0;
      for (const other of variants) {
        if ((other['id'] as string) === (v['id'] as string)) continue;
        const os = Number(other[num] ?? 0);
        const ot = Number(other['deliveries'] ?? 0);
        const of_ = Math.max(0, ot - os);
        const alphaOther = os + 1;
        const betaOther = of_ + 1;
        const meanOther = alphaOther / (alphaOther + betaOther);
        // P(self > other) approximation using normal approximation of difference
        const varSelf = (alphaSelf * betaSelf) / ((alphaSelf + betaSelf) ** 2 * (alphaSelf + betaSelf + 1));
        const varOther = (alphaOther * betaOther) / ((alphaOther + betaOther) ** 2 * (alphaOther + betaOther + 1));
        const z = (meanSelf - meanOther) / Math.sqrt(varSelf + varOther + 1e-9);
        const p = 0.5 * (1 + Math.tanh(z * 0.7978845608));  // approx Φ(z)
        winProb *= p;
      }

      await this.prisma.$executeRawUnsafe(
        `UPDATE ab_variants SET win_probability = $1 WHERE id = $2::uuid`,
        Math.min(1, Math.max(0, winProb)),
        v['id'],
      );
    }
  }
}

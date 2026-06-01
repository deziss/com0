import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { UsageAlertsService } from '../usage-alerts/usage-alerts.service.js';

interface UsageRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  subscription_id: string | null;
  metric: string;
  quantity: bigint;
  unit: string;
  charged_micros_usd: bigint | null;
  provider: string | null;
  message_id: string | null;
  idempotency_key: string | null;
  occurred_at: Date;
}

interface AggRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  subscription_id: string | null;
  metric: string;
  period_start: Date;
  period_end: Date;
  quantity: bigint;
  charged_micros_usd: bigint;
  stripe_usage_record_id: string | null;
  flushed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class UsageRecordService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly alerts: UsageAlertsService,
  ) {}

  async record(
    tenantId: string,
    metric: string,
    quantity: number,
    opts: {
      projectId?: string;
      subscriptionId?: string;
      unit?: string;
      chargedMicrosUsd?: number;
      provider?: string;
      messageId?: string;
      idempotencyKey?: string;
    } = {},
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<UsageRow[]>(
      `INSERT INTO usage_records
         (tenant_id, project_id, subscription_id, metric, quantity, unit,
          charged_micros_usd, provider, message_id, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (tenant_id, idempotency_key)
         WHERE idempotency_key IS NOT NULL
       DO NOTHING
       RETURNING *`,
      tenantId,
      opts.projectId ?? null,
      opts.subscriptionId ?? null,
      metric,
      quantity,
      opts.unit ?? 'count',
      opts.chargedMicrosUsd ?? null,
      opts.provider ?? null,
      opts.messageId ?? null,
      opts.idempotencyKey ?? null,
    );
    // Best-effort threshold evaluation. Alerts firing on this record
    // must not block the usage write itself; a missed eval just means
    // the next record (or scheduled tick) catches the threshold.
    this.alerts.evaluate().catch(() => undefined);
    return row ?? null;
  }

  async recordBatch(
    records: Array<{
      tenantId: string;
      metric: string;
      quantity: number;
      projectId?: string;
      subscriptionId?: string;
      unit?: string;
      chargedMicrosUsd?: number;
      provider?: string;
      messageId?: string;
      idempotencyKey?: string;
    }>,
  ) {
    if (!records.length) return;
    const placeholders = records
      .map(
        (_, i) =>
          `($${i * 10 + 1},$${i * 10 + 2},$${i * 10 + 3},$${i * 10 + 4},$${i * 10 + 5},$${i * 10 + 6},$${i * 10 + 7},$${i * 10 + 8},$${i * 10 + 9},$${i * 10 + 10})`,
      )
      .join(',');
    const params = records.flatMap((r) => [
      r.tenantId,
      r.projectId ?? null,
      r.subscriptionId ?? null,
      r.metric,
      r.quantity,
      r.unit ?? 'count',
      r.chargedMicrosUsd ?? null,
      r.provider ?? null,
      r.messageId ?? null,
      r.idempotencyKey ?? null,
    ]);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO usage_records
         (tenant_id, project_id, subscription_id, metric, quantity, unit,
          charged_micros_usd, provider, message_id, idempotency_key)
       VALUES ${placeholders}
       ON CONFLICT (tenant_id, idempotency_key)
         WHERE idempotency_key IS NOT NULL
       DO NOTHING`,
      ...params,
    );
  }

  async currentPeriodTotal(
    tenantId: string,
    metric: string,
    opts: { subscriptionId?: string; periodStart?: Date } = {},
  ) {
    const start = opts.periodStart ?? new Date(new Date().setDate(1));
    const [row] = await this.prisma.$queryRawUnsafe<
      Array<{ quantity: bigint; charged: bigint | null }>
    >(
      `SELECT SUM(quantity)::bigint           AS quantity,
              SUM(charged_micros_usd)::bigint AS charged
       FROM   usage_records
       WHERE  tenant_id   = $1
         AND  metric      = $2
         AND  occurred_at >= $3
         ${opts.subscriptionId ? 'AND subscription_id = $4' : ''}`,
      tenantId,
      metric,
      start,
      ...(opts.subscriptionId ? [opts.subscriptionId] : []),
    );
    return {
      quantity: Number(row?.quantity ?? 0),
      chargedUsd: row?.charged != null ? Number(row.charged) / 1_000_000 : 0,
    };
  }

  async aggregate(
    tenantId: string,
    metric: string,
    periodStart: Date,
    periodEnd: Date,
    opts: { subscriptionId?: string; projectId?: string } = {},
  ) {
    const [sum] = await this.prisma.$queryRawUnsafe<
      Array<{ quantity: bigint; charged: bigint }>
    >(
      `SELECT COALESCE(SUM(quantity),0)::bigint           AS quantity,
              COALESCE(SUM(charged_micros_usd),0)::bigint AS charged
       FROM   usage_records
       WHERE  tenant_id   = $1
         AND  metric      = $2
         AND  occurred_at >= $3
         AND  occurred_at <  $4`,
      tenantId,
      metric,
      periodStart,
      periodEnd,
    );

    const [agg] = await this.prisma.$queryRawUnsafe<AggRow[]>(
      `INSERT INTO usage_aggregates
         (tenant_id, project_id, subscription_id, metric,
          period_start, period_end, quantity, charged_micros_usd)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, metric, period_start, period_end)
       DO UPDATE SET
         quantity           = EXCLUDED.quantity,
         charged_micros_usd = EXCLUDED.charged_micros_usd,
         updated_at         = now()
       RETURNING *`,
      tenantId,
      opts.projectId ?? null,
      opts.subscriptionId ?? null,
      metric,
      periodStart,
      periodEnd,
      Number(sum?.quantity ?? 0),
      Number(sum?.charged ?? 0),
    );
    return agg;
  }

  async sweepUnbilledAggregates(limit = 100) {
    return this.prisma.$queryRawUnsafe<AggRow[]>(
      `SELECT * FROM usage_aggregates
       WHERE flushed_at IS NULL
         AND period_end < now()
       ORDER BY period_start
       LIMIT $1`,
      limit,
    );
  }

  async markBilled(aggregateId: string, stripeUsageRecordId: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE usage_aggregates
       SET stripe_usage_record_id = $2, flushed_at = now(), updated_at = now()
       WHERE id = $1`,
      aggregateId,
      stripeUsageRecordId,
    );
  }

  async usageSummary(tenantId: string, windowDays = 30) {
    const since = new Date(Date.now() - windowDays * 86_400_000);
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ metric: string; quantity: bigint; charged: bigint | null }>
    >(
      `SELECT metric,
              SUM(quantity)::bigint           AS quantity,
              SUM(charged_micros_usd)::bigint AS charged
       FROM   usage_records
       WHERE  tenant_id = $1 AND occurred_at >= $2
       GROUP  BY metric
       ORDER  BY metric`,
      tenantId,
      since,
    );
    return rows.map((r) => ({
      metric: r.metric,
      quantity: Number(r.quantity),
      chargedUsd: r.charged != null ? Number(r.charged) / 1_000_000 : 0,
    }));
  }

  async topProjectsByUsage(
    tenantId: string,
    metric: string,
    windowDays = 30,
    limit = 10,
  ) {
    const since = new Date(Date.now() - windowDays * 86_400_000);
    return this.prisma.$queryRawUnsafe<
      Array<{ project_id: string; quantity: bigint }>
    >(
      `SELECT project_id, SUM(quantity)::bigint AS quantity
       FROM   usage_records
       WHERE  tenant_id   = $1
         AND  metric      = $2
         AND  occurred_at >= $3
         AND  project_id IS NOT NULL
       GROUP  BY project_id
       ORDER  BY quantity DESC
       LIMIT  $4`,
      tenantId,
      metric,
      since,
      limit,
    );
  }
}

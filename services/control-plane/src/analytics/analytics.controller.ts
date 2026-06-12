// Analytics endpoints — OpenSearch-preferred, Postgres fallback.
//
// When the OpenSearch ingest worker is up + healthy, we route reads to
// the rolled-up event indices (date_histogram + terms aggs hold up at
// hundreds of millions of rows). When OpenSearch is unreachable, we
// fall back to the same SQL aggregations against `messages` —
// adequate up to ~100k messages per project, where ClickHouse takes
// over in production-tier deployments.
//
// The wire shape is identical across both backends; the dashboard's
// pivot logic doesn't care which one served the response.

import { Controller, Get, Logger, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../common/prisma.service.js';
import { OpenSearchClient } from '../logs/opensearch/client.js';

interface VolumeBucket {
  bucket: Date;
  channel: string;
  status: string;
  count: bigint;
}

@ApiTags('analytics')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/analytics')
export class AnalyticsController {
  private readonly log = new Logger(AnalyticsController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly osc: OpenSearchClient,
  ) {}

  @Get('volume')
  async volume(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('window') window: '1h' | '24h' | '7d' | '30d' = '24h',
  ) {
    const { sinceMs, granularity } = windowToParams(window);

    if (this.osc.available) {
      try {
        const rows = await this.osc.volumeByBucket({
          tenantId,
          projectId,
          sinceMs,
          bucket: granularity === 'hour' ? '1h' : '1d',
        });
        return rows;
      } catch (e) {
        this.log.warn(`OpenSearch volume failed; falling back to Postgres: ${(e as Error).message}`);
      }
    }

    const since = new Date(Date.now() - sinceMs);
    // Bucket by hour for short windows, day for long ones.
    const truncUnit = granularity === 'hour' ? 'hour' : 'day';
    const rows = await this.prisma.$queryRawUnsafe<VolumeBucket[]>(
      `SELECT date_trunc($1, created_at) AS bucket,
              channel::text AS channel,
              status::text  AS status,
              COUNT(*)::bigint AS count
       FROM   messages
       WHERE  tenant_id = $2::uuid AND project_id = $3::uuid AND created_at >= $4
       GROUP  BY bucket, channel, status
       ORDER  BY bucket ASC`,
      truncUnit,
      tenantId,
      projectId,
      since,
    );
    return rows.map((r) => ({
      bucket: r.bucket.toISOString(),
      channel: r.channel,
      status: r.status,
      count: Number(r.count),
    }));
  }

  @Get('deliverability')
  async deliverability(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('window') window: '1h' | '24h' | '7d' | '30d' = '24h',
  ) {
    const { sinceMs } = windowToParams(window);

    if (this.osc.available) {
      try {
        const rows = await this.osc.deliverability({ tenantId, projectId, sinceMs });
        return rows.map((r) => ({
          channel: r.channel,
          sent: r.sent,
          delivered: r.delivered,
          failed: r.failed,
          deliveryRatePct: r.sent === 0 ? 0 : Math.round((r.delivered / r.sent) * 10_000) / 100,
          failureRatePct: r.sent === 0 ? 0 : Math.round((r.failed / r.sent) * 10_000) / 100,
        }));
      } catch (e) {
        this.log.warn(`OpenSearch deliverability failed; falling back to Postgres: ${(e as Error).message}`);
      }
    }

    const since = new Date(Date.now() - sinceMs);
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ channel: string; sent: bigint; delivered: bigint; failed: bigint }>
    >(
      `SELECT channel::text,
              COUNT(*) FILTER (WHERE direction = 'OUTBOUND')::bigint AS sent,
              COUNT(*) FILTER (WHERE status IN ('DELIVERED','READ','CLICKED'))::bigint AS delivered,
              COUNT(*) FILTER (WHERE status = 'FAILED')::bigint AS failed
       FROM   messages
       WHERE  tenant_id = $1::uuid AND project_id = $2::uuid AND created_at >= $3
       GROUP  BY channel
       ORDER  BY sent DESC`,
      tenantId,
      projectId,
      since,
    );
    return rows.map((r) => {
      const sent = Number(r.sent);
      const delivered = Number(r.delivered);
      const failed = Number(r.failed);
      return {
        channel: r.channel,
        sent,
        delivered,
        failed,
        deliveryRatePct: sent === 0 ? 0 : Math.round((delivered / sent) * 10_000) / 100,
        failureRatePct: sent === 0 ? 0 : Math.round((failed / sent) * 10_000) / 100,
      };
    });
  }

  @Get('spend')
  async spend(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('window') window: '24h' | '7d' | '30d' = '7d',
  ) {
    const { sinceMs, granularity } = windowToParams(window);
    const since = new Date(Date.now() - sinceMs);
    const truncUnit = granularity === 'hour' ? 'hour' : 'day';
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ bucket: Date; metric: string; charged: bigint }>
    >(
      `SELECT date_trunc($1, occurred_at) AS bucket,
              metric::text                AS metric,
              SUM(coalesce(charged_micros_usd, 0))::bigint AS charged
       FROM   usage_records
       WHERE  tenant_id = $2::uuid AND project_id = $3::uuid AND occurred_at >= $4
       GROUP  BY bucket, metric
       ORDER  BY bucket ASC`,
      truncUnit,
      tenantId,
      projectId,
      since,
    );
    return rows.map((r) => ({
      bucket: r.bucket.toISOString(),
      metric: r.metric,
      chargedUsd: Number(r.charged) / 1_000_000,
    }));
  }
}

function windowToParams(w: '1h' | '24h' | '7d' | '30d'): {
  sinceMs: number;
  granularity: 'hour' | 'day';
} {
  switch (w) {
    case '1h':
      return { sinceMs: 60 * 60 * 1000, granularity: 'hour' };
    case '24h':
      return { sinceMs: 24 * 60 * 60 * 1000, granularity: 'hour' };
    case '7d':
      return { sinceMs: 7 * 24 * 60 * 60 * 1000, granularity: 'day' };
    case '30d':
      return { sinceMs: 30 * 24 * 60 * 60 * 1000, granularity: 'day' };
  }
}

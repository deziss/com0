import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  deliverySummary(
    tenantId: string,
    projectId: string,
    opts: { from?: Date; to?: Date; channel?: string } = {},
  ) {
    return this.prisma.$queryRawUnsafe<
      Array<{ channel: string; status: string; count: bigint }>
    >(
      `SELECT m.channel, me.kind AS status, COUNT(*)::bigint AS count
       FROM   message_events me
       JOIN   messages m ON m.id = me.message_id
       WHERE  m.tenant_id  = $1
         AND  m.project_id = $2
         AND  ($3::text IS NULL OR m.channel = $3)
         AND  ($4::timestamptz IS NULL OR me.occurred_at >= $4)
         AND  ($5::timestamptz IS NULL OR me.occurred_at <  $5)
       GROUP  BY m.channel, me.kind
       ORDER  BY m.channel, me.kind`,
      tenantId,
      projectId,
      opts.channel ?? null,
      opts.from ?? null,
      opts.to ?? null,
    );
  }

  channelVolume(
    tenantId: string,
    projectId: string,
    opts: { from?: Date; to?: Date; granularity?: 'hour' | 'day' } = {},
  ) {
    const trunc = opts.granularity === 'hour' ? 'hour' : 'day';
    return this.prisma.$queryRawUnsafe<
      Array<{ bucket: Date; channel: string; count: bigint }>
    >(
      `SELECT date_trunc($3, m.created_at) AS bucket, m.channel, COUNT(*)::bigint AS count
       FROM   messages m
       WHERE  m.tenant_id  = $1
         AND  m.project_id = $2
         AND  ($4::timestamptz IS NULL OR m.created_at >= $4)
         AND  ($5::timestamptz IS NULL OR m.created_at <  $5)
       GROUP  BY bucket, m.channel
       ORDER  BY bucket ASC, m.channel`,
      tenantId,
      projectId,
      trunc,
      opts.from ?? null,
      opts.to ?? null,
    );
  }

  deliverabilityRate(
    tenantId: string,
    projectId: string,
    opts: { from?: Date; to?: Date; channel?: string } = {},
  ) {
    return this.prisma.$queryRawUnsafe<
      Array<{ channel: string; sent: bigint; delivered: bigint; failed: bigint; rate: string }>
    >(
      `SELECT m.channel,
              COUNT(*) FILTER (WHERE me.kind IN ('SENT','PROVIDER_ACCEPTED','DELIVERY_RECEIPT'))::bigint AS sent,
              COUNT(*) FILTER (WHERE me.kind IN ('DELIVERED','DELIVERY_RECEIPT'))::bigint               AS delivered,
              COUNT(*) FILTER (WHERE me.kind = 'FAILED')::bigint                                        AS failed,
              ROUND(
                COUNT(*) FILTER (WHERE me.kind IN ('DELIVERED','DELIVERY_RECEIPT'))::numeric /
                NULLIF(COUNT(*) FILTER (WHERE me.kind IN ('SENT','PROVIDER_ACCEPTED','DELIVERY_RECEIPT','FAILED')), 0) * 100,
                2
              )::text AS rate
       FROM   message_events me
       JOIN   messages m ON m.id = me.message_id
       WHERE  m.tenant_id  = $1
         AND  m.project_id = $2
         AND  ($3::text IS NULL OR m.channel = $3)
         AND  ($4::timestamptz IS NULL OR me.occurred_at >= $4)
         AND  ($5::timestamptz IS NULL OR me.occurred_at <  $5)
       GROUP  BY m.channel`,
      tenantId,
      projectId,
      opts.channel ?? null,
      opts.from ?? null,
      opts.to ?? null,
    );
  }

  topContacts(tenantId: string, projectId: string, limit = 20) {
    return this.prisma.$queryRawUnsafe<
      Array<{ contact_id: string; email: string | null; message_count: bigint }>
    >(
      `SELECT m.contact_id, c.email, COUNT(*)::bigint AS message_count
       FROM   messages m
       LEFT   JOIN contacts c ON c.id = m.contact_id
       WHERE  m.tenant_id  = $1
         AND  m.project_id = $2
         AND  m.contact_id IS NOT NULL
       GROUP  BY m.contact_id, c.email
       ORDER  BY message_count DESC
       LIMIT  $3`,
      tenantId,
      projectId,
      limit,
    );
  }

  unsubscribeRate(
    tenantId: string,
    projectId: string,
    opts: { from?: Date; to?: Date } = {},
  ) {
    return this.prisma.$queryRawUnsafe<
      Array<{ channel: string; total_sent: bigint; unsubscribes: bigint; rate: string }>
    >(
      `SELECT m.channel,
              COUNT(*) FILTER (WHERE me.kind IN ('SENT','DELIVERED','DELIVERY_RECEIPT'))::bigint AS total_sent,
              COUNT(*) FILTER (WHERE me.kind IN ('UNSUBSCRIBED','COMPLAINED'))::bigint           AS unsubscribes,
              ROUND(
                COUNT(*) FILTER (WHERE me.kind IN ('UNSUBSCRIBED','COMPLAINED'))::numeric /
                NULLIF(COUNT(*) FILTER (WHERE me.kind IN ('SENT','DELIVERED','DELIVERY_RECEIPT')), 0) * 100,
                4
              )::text AS rate
       FROM   message_events me
       JOIN   messages m ON m.id = me.message_id
       WHERE  m.tenant_id  = $1
         AND  m.project_id = $2
         AND  ($3::timestamptz IS NULL OR me.occurred_at >= $3)
         AND  ($4::timestamptz IS NULL OR me.occurred_at <  $4)
       GROUP  BY m.channel`,
      tenantId,
      projectId,
      opts.from ?? null,
      opts.to ?? null,
    );
  }

  usageSummary(
    tenantId: string,
    opts: { from?: Date; to?: Date; metric?: string } = {},
  ) {
    return this.prisma.$queryRawUnsafe<
      Array<{ project_id: string; metric: string; total: bigint; cost_usd: string }>
    >(
      `SELECT project_id::text, metric::text,
              SUM(quantity)::bigint                                              AS total,
              (SUM(COALESCE(charged_micros_usd, 0)) / 1000000.0)::numeric(14,6)::text AS cost_usd
       FROM   usage_records
       WHERE  tenant_id = $1
         AND  ($2::text IS NULL OR metric = $2)
         AND  ($3::timestamptz IS NULL OR occurred_at >= $3)
         AND  ($4::timestamptz IS NULL OR occurred_at <  $4)
       GROUP  BY project_id, metric
       ORDER  BY total DESC`,
      tenantId,
      opts.metric ?? null,
      opts.from ?? null,
      opts.to ?? null,
    );
  }

  bounceBreakdown(
    tenantId: string,
    projectId: string,
    opts: { from?: Date; to?: Date } = {},
  ) {
    return this.prisma.$queryRawUnsafe<
      Array<{ error_code: string | null; provider: string | null; count: bigint }>
    >(
      `SELECT m.failure_code AS error_code,
              m.provider,
              COUNT(*)::bigint AS count
       FROM   message_events me
       JOIN   messages m ON m.id = me.message_id
       WHERE  m.tenant_id  = $1
         AND  m.project_id = $2
         AND  me.kind      IN ('BOUNCED','FAILED')
         AND  ($3::timestamptz IS NULL OR me.occurred_at >= $3)
         AND  ($4::timestamptz IS NULL OR me.occurred_at <  $4)
       GROUP  BY m.failure_code, m.provider
       ORDER  BY count DESC`,
      tenantId,
      projectId,
      opts.from ?? null,
      opts.to ?? null,
    );
  }

  // Aggregate daily spend per project for the billing dashboard
  dailyCostByProject(
    tenantId: string,
    opts: { from?: Date; to?: Date } = {},
  ) {
    return this.prisma.$queryRawUnsafe<
      Array<{ day: Date; project_id: string; cost_usd: string }>
    >(
      `SELECT date_trunc('day', occurred_at) AS day,
              project_id::text,
              (SUM(COALESCE(charged_micros_usd, 0)) / 1000000.0)::numeric(14,4)::text AS cost_usd
       FROM   usage_records
       WHERE  tenant_id = $1
         AND  ($2::timestamptz IS NULL OR occurred_at >= $2)
         AND  ($3::timestamptz IS NULL OR occurred_at <  $3)
       GROUP  BY day, project_id
       ORDER  BY day ASC, cost_usd DESC`,
      tenantId,
      opts.from ?? null,
      opts.to ?? null,
    );
  }
}

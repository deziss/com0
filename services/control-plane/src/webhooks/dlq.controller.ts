// Webhook DLQ — failed delivery inspector + replay surface.
//
// A delivery lands in the DLQ after the retry policy is exhausted. The
// dashboard renders this controller's output as a sortable table; an
// operator can replay individual rows or topic-batch them.

import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ArrayMaxSize, IsArray, IsOptional, IsString, IsUUID } from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class ReplayDto {
  @IsArray() @ArrayMaxSize(500) @IsUUID(undefined, { each: true })
  ids!: string[];
}

class ReplayTopicDto {
  @IsOptional() @IsString() topic?: string;
  @IsOptional() @IsUUID() webhookId?: string;
}

@ApiTags('webhooks')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/webhook-deliveries')
export class WebhookDlqController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({
    summary:
      'List webhook deliveries with filtering — by status (PENDING/SUCCEEDED/FAILED/DEAD), ' +
      'topic, or webhook id. Most recent first.',
  })
  async list(
    @Param('tenantId') tenantId: string,
    @Query('status') status?: string,
    @Query('topic') topic?: string,
    @Query('webhookId') webhookId?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 50), 1), 200);
    const cursorAt = cursor ? new Date(cursor) : null;

    type Row = {
      id: string; webhook_id: string; topic: string; status: string;
      attempts: number; last_status_code: number | null; last_response_ms: number | null;
      last_response_body: string | null; next_attempt_at: Date | null; created_at: Date;
      webhook_name: string; webhook_url: string;
    };
    const params: unknown[] = [tenantId, limit + 1];
    const where: string[] = ['w.tenant_id = $1::uuid'];
    if (status)    { params.push(status);    where.push(`d.status = $${params.length}`); }
    if (topic)     { params.push(topic);     where.push(`d.topic = $${params.length}`); }
    if (webhookId) { params.push(webhookId); where.push(`d.webhook_id = $${params.length}::uuid`); }
    if (cursorAt)  { params.push(cursorAt);  where.push(`d.created_at < $${params.length}::timestamptz`); }
    const query = `SELECT d.*, w.name AS webhook_name, w.url AS webhook_url
       FROM webhook_deliveries d
       JOIN webhooks w ON w.id = d.webhook_id
       WHERE ${where.join(' AND ')}
       ORDER BY d.created_at DESC
       LIMIT $2`;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      query,
      ...params,
    );

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      deliveries: page.map((d) => ({
        id: d.id,
        webhookId: d.webhook_id,
        webhookName: d.webhook_name,
        webhookUrl: d.webhook_url,
        topic: d.topic,
        status: d.status,
        attempts: d.attempts,
        lastStatusCode: d.last_status_code,
        lastResponseMs: d.last_response_ms,
        lastResponseBody: d.last_response_body?.slice(0, 500) ?? null,
        nextAttemptAt: d.next_attempt_at?.toISOString() ?? null,
        createdAt: d.created_at.toISOString(),
      })),
      nextCursor: hasMore ? page[page.length - 1]!.created_at.toISOString() : null,
      hasMore,
    };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Fetch a single delivery, including the full payload.' })
  async get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    const rows = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT d.*, jsonb_build_object('name', w.name, 'url', w.url) AS webhook
       FROM webhook_deliveries d
       JOIN webhooks w ON w.id = d.webhook_id
       WHERE d.id = $1::uuid AND w.tenant_id = $2::uuid LIMIT 1`,
      id, tenantId,
    );
    if (!rows[0]) throw new Error('delivery not found');
    return rows[0];
  }

  @Post('replay')
  @HttpCode(202)
  @Audit('webhook.replay_deliveries', { resourceType: 'WebhookDelivery' })
  @ApiOperation({
    summary:
      'Replay a list of failed deliveries by id. Each row is reset to PENDING with attempts=0 ' +
      'and `nextAttemptAt = now()`; the webhook-pump picks them up on its next tick.',
  })
  async replay(
    @Param('tenantId') tenantId: string,
    @Body() dto: ReplayDto,
  ): Promise<{ requeued: number }> {
    // Tenant-scope guard: look up which of the requested ids actually
    // belong to this tenant before resetting them.
    const valid = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT d.id FROM webhook_deliveries d
       JOIN webhooks w ON w.id = d.webhook_id
       WHERE w.tenant_id = $1::uuid AND d.id = ANY($2::uuid[])`,
      tenantId, dto.ids,
    );
    const ids = valid.map((v) => v.id);
    if (ids.length === 0) return { requeued: 0 };
    const requeued = await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_deliveries
       SET status = 'PENDING', attempts = 0, next_attempt_at = now(),
           last_status_code = NULL, last_response_ms = NULL, last_response_body = NULL,
           updated_at = now()
       WHERE id = ANY($1::uuid[])`,
      ids,
    );
    return { requeued: Number(requeued) };
  }

  @Post('replay-topic')
  @HttpCode(202)
  @Audit('webhook.replay_topic', { resourceType: 'WebhookDelivery' })
  @ApiOperation({
    summary:
      'Mass-replay every DEAD delivery matching a topic + optional webhook filter. ' +
      'Useful after fixing a broken receiver.',
  })
  async replayTopic(
    @Param('tenantId') tenantId: string,
    @Body() dto: ReplayTopicDto,
  ): Promise<{ requeued: number }> {
    const params: unknown[] = [tenantId];
    const where: string[] = [`w.tenant_id = $1::uuid`, `d.status = 'DEAD_LETTER'`];
    if (dto.topic)     { params.push(dto.topic);     where.push(`d.topic = $${params.length}`); }
    if (dto.webhookId) { params.push(dto.webhookId); where.push(`d.webhook_id = $${params.length}::uuid`); }
    const query = `UPDATE webhook_deliveries d
       SET status = 'PENDING', attempts = 0, next_attempt_at = now(),
           last_status_code = NULL, last_response_ms = NULL, last_response_body = NULL,
           updated_at = now()
       FROM webhooks w
       WHERE d.webhook_id = w.id AND ${where.join(' AND ')}`;
    const requeued = await this.prisma.$executeRawUnsafe(
      query,
      ...params,
    );
    return { requeued: Number(requeued) };
  }

  @Get('summary/by-webhook')
  @ApiOperation({
    summary: 'DLQ counts per webhook — used by the dashboard health card.',
  })
  async summary(@Param('tenantId') tenantId: string) {
    type Row = {
      webhook_id: string;
      webhook_name: string;
      pending: bigint;
      failed: bigint;
      dead: bigint;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT w.id AS webhook_id, w.name AS webhook_name,
              SUM(CASE WHEN d.status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN d.status = 'FAILED' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN d.status = 'DEAD_LETTER' THEN 1 ELSE 0 END) AS dead
       FROM webhooks w
       LEFT JOIN webhook_deliveries d ON d.webhook_id = w.id
       WHERE w.tenant_id = $1::uuid
       GROUP BY w.id, w.name
       ORDER BY dead DESC, failed DESC`,
      tenantId,
    );
    return rows.map((r) => ({
      webhookId: r.webhook_id,
      webhookName: r.webhook_name,
      pending: Number(r.pending),
      failed: Number(r.failed),
      dead: Number(r.dead),
    }));
  }
}

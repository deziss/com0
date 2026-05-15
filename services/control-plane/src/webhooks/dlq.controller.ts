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

    const rows = await this.prisma.webhookDelivery.findMany({
      where: {
        webhook: { tenantId },
        ...(status ? { status: status as never } : {}),
        ...(topic ? { topic } : {}),
        ...(webhookId ? { webhookId } : {}),
        ...(cursorAt ? { createdAt: { lt: cursorAt } } : {}),
      },
      include: { webhook: { select: { name: true, url: true } } },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      deliveries: page.map((d) => ({
        id: d.id,
        webhookId: d.webhookId,
        webhookName: d.webhook.name,
        webhookUrl: d.webhook.url,
        topic: d.topic,
        status: d.status,
        attempts: d.attempts,
        lastStatusCode: d.lastStatusCode,
        lastResponseMs: d.lastResponseMs,
        lastResponseBody: d.lastResponseBody?.slice(0, 500) ?? null,
        nextAttemptAt: d.nextAttemptAt?.toISOString() ?? null,
        createdAt: d.createdAt.toISOString(),
      })),
      nextCursor: hasMore ? page[page.length - 1].createdAt.toISOString() : null,
      hasMore,
    };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Fetch a single delivery, including the full payload.' })
  async get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    const d = await this.prisma.webhookDelivery.findFirst({
      where: { id, webhook: { tenantId } },
      include: { webhook: { select: { name: true, url: true } } },
    });
    if (!d) throw new Error('delivery not found');
    return d;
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
    const valid = await this.prisma.webhookDelivery.findMany({
      where: { id: { in: dto.ids }, webhook: { tenantId } },
      select: { id: true },
    });
    const ids = valid.map((v) => v.id);
    if (ids.length === 0) return { requeued: 0 };
    const requeued = await this.prisma.webhookDelivery.updateMany({
      where: { id: { in: ids } },
      data: {
        status: 'PENDING' as never,
        attempts: 0,
        nextAttemptAt: new Date(),
        lastStatusCode: null,
        lastResponseMs: null,
        lastResponseBody: null,
      },
    });
    return { requeued: requeued.count };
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
    const requeued = await this.prisma.webhookDelivery.updateMany({
      where: {
        webhook: { tenantId },
        status: 'DEAD' as never,
        ...(dto.topic ? { topic: dto.topic } : {}),
        ...(dto.webhookId ? { webhookId: dto.webhookId } : {}),
      },
      data: {
        status: 'PENDING' as never,
        attempts: 0,
        nextAttemptAt: new Date(),
        lastStatusCode: null,
        lastResponseMs: null,
        lastResponseBody: null,
      },
    });
    return { requeued: requeued.count };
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
              SUM(CASE WHEN d.status = 'DEAD' THEN 1 ELSE 0 END) AS dead
       FROM webhooks w
       LEFT JOIN webhook_deliveries d ON d."webhookId" = w.id
       WHERE w."tenantId" = $1::uuid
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

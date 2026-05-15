import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsNumber, IsOptional, IsString, Max } from 'class-validator';
import type { Request } from 'express';
import { DlqService } from './dlq.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class RetryBatchDto {
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsNumber() @Max(500) limit?: number;
}

class DiscardDto {
  @IsOptional() @IsString() reason?: string;
}

@ApiTags('dlq')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/dlq')
export class DlqController {
  constructor(private readonly dlq: DlqService) {}

  @Get('stats')
  @ApiOperation({
    summary:
      'DLQ depth per channel + oldest pending message age. The dashboard ' +
      'badge polls this; depth > 0 shows a red dot on the Logs nav item.',
  })
  stats(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
  ) {
    return this.dlq.stats(tenantId, projectId);
  }

  @Get()
  @ApiOperation({
    summary:
      'List DLQ messages. Defaults to PENDING+RETRYING status. Use ' +
      '?status=DISCARDED or ?status=RETRIED_OK to browse history.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
    @Query('channel') channel?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    return this.dlq.list({
      tenantId, projectId, channel, status,
      limit: limit ? Number(limit) : undefined,
      before,
    });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.dlq.get(tenantId, id);
  }

  @Post(':id/retry')
  @HttpCode(200)
  @Audit('dlq.retry', { resourceType: 'DlqMessage' })
  @ApiOperation({
    summary:
      'Re-enqueue a single failed message. Writes an outbox row for the ' +
      'channel dispatcher to pick up. Status moves to RETRYING until the ' +
      'dispatcher updates it.',
  })
  retry(@Req() req: Request, @Param('tenantId') tenantId: string, @Param('id') id: string) {
    const user = req.user as { id: string };
    return this.dlq.retry({ tenantId, id, actorId: user.id });
  }

  @Post('retry-batch')
  @Audit('dlq.retry_batch', { resourceType: 'DlqMessage' })
  @ApiOperation({
    summary:
      'Retry up to `limit` pending messages (default 100). Optionally ' +
      'filter to a single channel. Useful after a provider outage ends.',
  })
  retryBatch(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
    @Body() dto?: RetryBatchDto,
  ) {
    const user = req.user as { id: string };
    return this.dlq.retryBatch({
      tenantId,
      projectId,
      channel: dto?.channel,
      limit: dto?.limit,
      actorId: user.id,
    });
  }

  @Post(':id/discard')
  @HttpCode(204)
  @Audit('dlq.discard', { resourceType: 'DlqMessage' })
  @ApiOperation({
    summary:
      'Permanently discard a DLQ message. Writes an audit event (for SOC 2 ' +
      'evidence) and marks the row DISCARDED. Row is kept for 30 days then ' +
      'swept by the retention job.',
  })
  async discard(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: DiscardDto,
  ): Promise<void> {
    const user = req.user as { id: string };
    await this.dlq.discard({ tenantId, id, actorId: user.id, reason: dto.reason });
  }
}

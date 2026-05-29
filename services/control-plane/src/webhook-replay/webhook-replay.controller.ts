import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsBoolean, IsOptional, IsString, IsUUID } from 'class-validator';
import type { Request } from 'express';
import { WebhookReplayService } from './webhook-replay.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateReplayDto {
  @IsUUID() webhookId!: string;
  @IsString() rangeStart!: string;
  @IsString() rangeEnd!: string;
  @IsOptional() @IsString() topicFilter?: string;
  @IsOptional() @IsBoolean() failuresOnly?: boolean;
  @IsOptional() @IsString() reason?: string;
}

class CancelDto {
  @IsString() reason!: string;
}

@ApiTags('webhook-replay')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/webhook-replay')
export class WebhookReplayController {
  constructor(private readonly replay: WebhookReplayService) {}

  @Post('jobs')
  @Audit('webhook_replay.create', { resourceType: 'WebhookReplayJob' })
  @ApiOperation({
    summary:
      'Create a replay job over a time window. Pre-counts candidate rows ' +
      'so the operator can sanity-check before the worker starts. Replayed ' +
      'events are sent with an X-Com0-Replay header so the customer can ' +
      'dedupe.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateReplayDto,
  ) {
    const user = req.user as { id: string };
    return this.replay.createJob({
      tenantId,
      ...dto,
      triggeredBy: user.id,
    });
  }

  @Get('jobs')
  list(@Param('tenantId') tenantId: string) {
    return this.replay.list(tenantId);
  }

  @Get('jobs/:id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.replay.get(tenantId, id);
  }

  @Post('jobs/:id/cancel')
  @Audit('webhook_replay.cancel', { resourceType: 'WebhookReplayJob' })
  cancel(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: CancelDto,
  ) {
    return this.replay.cancel({ tenantId, jobId: id, reason: dto.reason });
  }
}

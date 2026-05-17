import {
  Controller, Get, Post, Patch, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsDateString, IsArray } from 'class-validator';
import { WebhookDeliveriesService } from './webhook-deliveries.service.js';

class CreateReplayDto {
  @IsDateString() fromTime!: string;
  @IsDateString() toTime!: string;
  @IsOptional() @IsArray() eventTypes?: string[];
  @IsString() requestedBy!: string;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/webhooks/:webhookId/deliveries')
export class WebhookDeliveriesController {
  constructor(private readonly svc: WebhookDeliveriesService) {}

  @Get()
  list(
    @Param('webhookId') webhookId: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listDeliveries(webhookId, {
      status,
      limit:  limit  ? parseInt(limit,  10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.svc.getDelivery(id);
  }

  @Patch(':id/requeue')
  @HttpCode(HttpStatus.NO_CONTENT)
  requeue(@Param('id') id: string) {
    return this.svc.requeueFailed(id);
  }

  @Patch(':id/discard')
  @HttpCode(HttpStatus.NO_CONTENT)
  discard(@Param('id') id: string) {
    return this.svc.discard(id);
  }

  @Get('stats')
  stats(
    @Param('webhookId') webhookId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.svc.deliveryStats(webhookId, new Date(from), new Date(to));
  }

  @Post('replay')
  @HttpCode(HttpStatus.CREATED)
  createReplay(
    @Param('webhookId') webhookId: string,
    @Param('projectId') projectId: string,
    @Body() body: CreateReplayDto,
  ) {
    return this.svc.createReplayRequest(webhookId, projectId, body.requestedBy, {
      fromTime:   new Date(body.fromTime),
      toTime:     new Date(body.toTime),
      eventTypes: body.eventTypes,
    });
  }
}

@Controller('internal/webhook-deliveries')
export class WebhookDeliveriesInternalController {
  constructor(private readonly svc: WebhookDeliveriesService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() body: {
    webhookId: string; projectId: string; tenantId: string;
    eventType: string; payloadBody: string;
  }) {
    return this.svc.create(body.webhookId, body.projectId, body.tenantId, body);
  }

  @Post('claim')
  @HttpCode(HttpStatus.OK)
  claim(@Query('limit') limit?: string) {
    return this.svc.claimPending(limit ? parseInt(limit, 10) : 50);
  }

  @Post(':id/attempt')
  recordAttempt(
    @Param('id') deliveryId: string,
    @Body() body: {
      endpointUrl: string; requestHeaders?: Record<string, any>;
      responseStatus?: number; responseHeaders?: Record<string, any>;
      responseBody?: string; durationMs?: number; errorMsg?: string;
    },
  ) {
    return this.svc.recordAttempt(deliveryId, body);
  }

  @Post('replay/:id/process')
  @HttpCode(HttpStatus.OK)
  processReplay(@Param('id') replayId: string) {
    return this.svc.processReplay(replayId);
  }
}

import {
  Controller, Get, Post, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsEmail, IsDateString } from 'class-validator';
import { BounceHandlerService } from './bounce-handler.service.js';

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/bounce')
export class BounceHandlerController {
  constructor(private readonly svc: BounceHandlerService) {}

  @Get('events')
  recentEvents(@Param('projectId') projectId: string, @Query('limit') limit?: string) {
    return this.svc.recentBounceEvents(projectId, limit ? parseInt(limit, 10) : 50);
  }

  @Get('stats')
  stats(
    @Query('tenantId') tenantId: string,
    @Query('domain') domain: string,
    @Query('windowHours') windowHours?: string,
  ) {
    return this.svc.bounceRateStats(tenantId, domain, windowHours ? parseInt(windowHours, 10) : 24);
  }
}

@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/suppression')
export class SuppressionController {
  constructor(private readonly svc: BounceHandlerService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listSuppressions(tenantId, {
      limit:  limit  ? parseInt(limit,  10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Post('check')
  @HttpCode(HttpStatus.OK)
  check(@Param('tenantId') tenantId: string, @Body('email') email: string) {
    return this.svc.isSuppressed(tenantId, email).then(suppressed => ({ email, suppressed }));
  }

  @Post()
  add(
    @Param('tenantId') tenantId: string,
    @Body('email') email: string,
    @Body('expiresAt') expiresAt?: string,
  ) {
    return this.svc.addManualSuppression(tenantId, email, expiresAt ? new Date(expiresAt) : undefined);
  }

  @Delete(':email')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('tenantId') tenantId: string,
    @Param('email') email: string,
    @Body('reason') reason: string,
  ) {
    return this.svc.removeSuppression(tenantId, email, reason);
  }
}

@Controller('internal/bounce')
export class BounceHandlerInternalController {
  constructor(private readonly svc: BounceHandlerService) {}

  @Post('events')
  @HttpCode(HttpStatus.OK)
  process(@Body() body: {
    projectId: string; tenantId: string; provider: string;
    providerEventId?: string; eventType: string; bounceType?: string;
    bounceSubtype?: string; recipient: string; diagnosticCode?: string;
    feedbackType?: string; messageId?: string; rawPayload?: Record<string, any>;
  }) {
    return this.svc.processEvent(body.projectId, body.tenantId, body);
  }

  @Post('sends')
  @HttpCode(HttpStatus.NO_CONTENT)
  recordSends(@Body() body: { tenantId: string; domain: string; count: number }) {
    return this.svc.recordSends(body.tenantId, body.domain, body.count);
  }
}

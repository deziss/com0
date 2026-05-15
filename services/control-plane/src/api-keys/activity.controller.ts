import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ApiKeyActivityService } from './activity.service.js';

@ApiTags('api-keys')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/api-keys/:apiKeyId/activity')
export class ApiKeyActivityController {
  constructor(private readonly activity: ApiKeyActivityService) {}

  @Get()
  @ApiOperation({
    summary:
      'Per-minute activity buckets for an API key — IP, user agent, request + error counts, ' +
      'bytes in/out, last status. Default window is the last 7 days; bound by `since` + `until`.',
  })
  timeline(
    @Param('tenantId') tenantId: string,
    @Param('apiKeyId') apiKeyId: string,
    @Query('since') since?: string,
    @Query('until') until?: string,
    @Query('limit') limit?: string,
  ) {
    return this.activity.timeline(tenantId, apiKeyId, {
      sinceIso: since,
      untilIso: until,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('summary')
  @ApiOperation({
    summary:
      'Roll-up: totals, error rate, unique IPs, top 10 source IPs, hourly histogram. Backs the ' +
      'API key detail card on the dashboard.',
  })
  summary(
    @Param('tenantId') tenantId: string,
    @Param('apiKeyId') apiKeyId: string,
    @Query('windowDays') windowDays?: string,
  ) {
    return this.activity.summary(tenantId, apiKeyId, windowDays ? Number(windowDays) : 7);
  }
}

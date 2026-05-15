import { Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { CostAnomalyService } from './anomaly.service.js';

@ApiTags('cost-anomaly')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/cost-anomalies')
export class CostAnomalyController {
  constructor(private readonly anomaly: CostAnomalyService) {}

  @Get()
  @ApiOperation({
    summary:
      'Recent cost anomalies — last 14 days. Backs the cost-explorer banner that warns ' +
      '"SMS spend on project X is 5× the trailing-week median for this hour".',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
    @Query('days') days?: string,
  ) {
    return this.anomaly.listRecent(tenantId, projectId ?? null, days ? Number(days) : 14);
  }

  @Post('sweep')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Force a fresh sweep for this tenant. The hourly cron runs this automatically; the ' +
      'manual trigger is for "I just deployed a fix and want to verify it stops alerting" ' +
      'workflows.',
  })
  sweep(@Param('tenantId') tenantId: string) {
    return this.anomaly.sweep({ tenantId });
  }
}

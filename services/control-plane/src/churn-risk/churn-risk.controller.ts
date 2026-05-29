import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ChurnRiskService } from './churn-risk.service.js';

@ApiTags('churn-risk')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/churn-risk')
export class ChurnRiskController {
  constructor(private readonly churn: ChurnRiskService) {}

  @Get('latest')
  @ApiOperation({
    summary:
      'Latest computed risk score for the tenant. Score is 0..100; bucket is ' +
      'HEALTHY/WATCH/AT_RISK/CRITICAL. top_signals explains *why* — used by the ' +
      'CS dashboard so a rep knows the talking points before reaching out.',
  })
  latest(@Param('tenantId') tenantId: string) {
    return this.churn.latest(tenantId);
  }

  @Get('trend')
  trend(@Param('tenantId') tenantId: string, @Query('days') days?: string) {
    return this.churn.trend(tenantId, days ? Number(days) : 30);
  }
}

// Internal CS dashboard surface — no tenant param, lists all flagged
// accounts globally. Restricted via permission check upstream of this
// route (the JWT guard accepts only com0 staff identities for routes
// under /admin/).
@ApiTags('churn-risk')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/churn-risk')
export class ChurnRiskAdminController {
  constructor(private readonly churn: ChurnRiskService) {}

  @Get('flagged')
  flagged() {
    return this.churn.flaggedAccounts();
  }
}

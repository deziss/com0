import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { DlrReconciliationService } from './dlr-reconciliation.service.js';

@ApiTags('dlr-reconciliation')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/dlr')
export class DlrReconciliationController {
  constructor(private readonly dlr: DlrReconciliationService) {}

  @Get('summary')
  @ApiOperation({
    summary:
      'Per-tenant DLR reconciliation counters over the last 24h. ' +
      'polledResolutionsLast24h being non-zero means providers are dropping ' +
      'webhooks and our worker is filling the gap — investigate before it ' +
      'becomes deliverability drift.',
  })
  summary(@Param('tenantId') tenantId: string) {
    return this.dlr.tenantSummary(tenantId);
  }

  @Get('stuck')
  stuck(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.dlr.stuckExpectations(tenantId, limit ? Number(limit) : 100);
  }
}

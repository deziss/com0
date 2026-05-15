import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { CostLogService } from './cost-log.service.js';

@ApiTags('cost-log')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/cost-log')
export class CostLogController {
  constructor(private readonly cost: CostLogService) {}

  @Get('messages/:messageId')
  @ApiOperation({
    summary:
      'Per-message cost breakdown — provider cost, Com0 margin, tax, total. Surfaces drift ' +
      'between the stored cost (charged at send time) and the current rate-card recompute, ' +
      'so an operator chasing an invoice question can see exactly where the cents went.',
  })
  forMessage(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('messageId') messageId: string,
  ) {
    return this.cost.forMessage(tenantId, projectId, messageId);
  }

  @Get('rollup/by-channel-country')
  @ApiOperation({
    summary:
      'Spend rollup grouped by channel × destination country over the last `days`. Backs ' +
      'the cost-explorer pivot view. ',
  })
  rollup(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('days') days?: string,
  ) {
    return this.cost.rollupByChannelCountry(tenantId, projectId, days ? Number(days) : 30);
  }
}

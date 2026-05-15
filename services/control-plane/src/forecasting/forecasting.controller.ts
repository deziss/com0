import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ForecastingService } from './forecasting.service.js';

@ApiTags('forecasting')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/forecasting')
export class ForecastingController {
  constructor(private readonly forecasting: ForecastingService) {}

  @Get('end-of-month')
  @ApiOperation({
    summary:
      'Forecast end-of-month spend with three models — linear, day-of-week median, and ' +
      'trailing-7 exponentially-weighted. Returns the median projection + a spread-driven ' +
      'confidence flag so the dashboard tile renders "$12,400 ± 8% (HIGH confidence)".',
  })
  endOfMonth(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
  ) {
    return this.forecasting.forecast({
      tenantId,
      projectId: projectId ?? null,
    });
  }
}

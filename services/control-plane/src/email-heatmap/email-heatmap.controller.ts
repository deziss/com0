import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { EmailHeatmapService } from './email-heatmap.service.js';

@ApiTags('email-heatmap')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/email-heatmap/:templateId')
export class EmailHeatmapController {
  constructor(private readonly heatmap: EmailHeatmapService) {}

  @Get('links')
  @ApiOperation({
    summary:
      'Per-link rollup for one template: opens, clicks, click-rate, ' +
      'first/last click. Sorted by clicks descending.',
  })
  links(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.heatmap.templateLinks({ tenantId, templateId });
  }

  @Get('zones')
  zones(@Param('tenantId') tenantId: string, @Param('templateId') templateId: string) {
    return this.heatmap.zoneRollup({ tenantId, templateId });
  }

  @Get('trend')
  trend(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
    @Query('linkUrl') linkUrl: string,
    @Query('days') days?: string,
  ) {
    return this.heatmap.linkTrend({
      tenantId,
      templateId,
      linkUrl,
      days: days ? Number(days) : 30,
    });
  }
}

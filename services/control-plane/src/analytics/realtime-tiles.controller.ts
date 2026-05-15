// Initial-snapshot endpoint that the dashboard tile widget calls on
// cold load. After that, deltas flow over the realtime hub WebSocket;
// the snapshot lets the tile render without flickering 0 → real value.

import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { RealtimeTilesService } from './realtime-tiles.service.js';

@ApiTags('analytics')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/analytics/tiles')
export class RealtimeTilesController {
  constructor(private readonly tiles: RealtimeTilesService) {}

  @Get('snapshot')
  @ApiOperation({
    summary:
      'Initial values for every dashboard tile. The dashboard subsequently subscribes to ' +
      'the realtime hub WebSocket and applies deltas; this endpoint is the cold-load seed.',
  })
  snapshot(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
  ) {
    return this.tiles.snapshot(tenantId, projectId ?? null);
  }
}

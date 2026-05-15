import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { RoutingOptimizerService } from './optimizer.service.js';
import type { RateChannel } from '../cost/rate-cards.js';

@ApiTags('routing-optimizer')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/routing-optimizer')
export class RoutingOptimizerController {
  constructor(private readonly optimizer: RoutingOptimizerService) {}

  @Get('rank')
  @ApiOperation({
    summary:
      'Rank carriers for a (channel, country) combo by combined cost / health / saturation. ' +
      'Returns the full ranked list + a recommended provider; the dispatcher consults this on ' +
      'every send (cached 30s upstream of this endpoint).',
  })
  rank(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('channel') channel: RateChannel,
    @Query('country') country: string,
    @Query('smsBody') smsBody?: string,
    @Query('voiceMinutes') voiceMinutesRaw?: string,
  ) {
    const voiceMinutes = voiceMinutesRaw ? Number(voiceMinutesRaw) : undefined;
    return this.optimizer.rank({
      tenantId,
      projectId,
      channel,
      country,
      smsBody,
      voiceMinutes: Number.isFinite(voiceMinutes) ? voiceMinutes : undefined,
    });
  }
}

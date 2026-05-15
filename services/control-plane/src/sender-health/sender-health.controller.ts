import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { SenderHealthService } from './sender-health.service.js';

@ApiTags('sender-health')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId')
export class SenderHealthController {
  constructor(private readonly health: SenderHealthService) {}

  @Get('projects/:projectId/sender-health')
  @ApiOperation({
    summary:
      'Compute deliverability health (bounce / complaint / failure / opt-out rates) for every ' +
      'sender in the project. Verdicts use carrier-published thresholds — pause sending on a ' +
      'CRITICAL signal before your reputation cascades into a hard block.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('windowDays') windowDays?: string,
  ) {
    return this.health.forProject(tenantId, projectId, windowDays ? Number(windowDays) : 7);
  }

  @Get('senders/:senderId/health')
  @ApiOperation({ summary: 'Health for one sender. Same shape; backs the channel detail page.' })
  one(
    @Param('tenantId') tenantId: string,
    @Param('senderId') senderId: string,
    @Query('windowDays') windowDays?: string,
  ) {
    return this.health.forSender(tenantId, senderId, windowDays ? Number(windowDays) : 7);
  }
}

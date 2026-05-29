import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Min } from 'class-validator';
import {
  DeflectionMetricsService,
  type DeflectionOutcome,
  type HandoffReason,
} from './deflection-metrics.service.js';

class RecordDto {
  @IsUUID() conversationId!: string;
  @IsOptional() @IsUUID() agentId?: string;
  @IsString() channel!: string;
  @IsIn(['AUTO_RESOLVED', 'HANDED_OFF', 'ABANDONED', 'NOT_HANDLED'])
  outcome!: DeflectionOutcome;
  @IsOptional() @IsIn(['LOW_CONFIDENCE', 'USER_REQUEST', 'GUARDRAIL', 'TIMEOUT'])
  handoffReason?: HandoffReason;
  @IsOptional() @IsInt() @Min(0) handleTimeMs?: number;
  @IsOptional() @IsInt() @Min(0) agentTurns?: number;
  @IsOptional() @IsInt() @Min(0) costCents?: number;
  @IsOptional() @IsUUID() terminalMessageId?: string;
}

@ApiTags('deflection-metrics')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/deflection')
export class DeflectionMetricsController {
  constructor(private readonly deflection: DeflectionMetricsService) {}

  @Post('events')
  @ApiOperation({
    summary:
      'Record a terminal conversation event. Idempotent by conversationId — ' +
      'agent runtime retries can\'t double-count. AUTO_RESOLVED + HANDED_OFF + ' +
      'ABANDONED form the denominator for deflection rate; NOT_HANDLED is ' +
      'excluded (the agent never engaged).',
  })
  record(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: RecordDto,
  ) {
    return this.deflection.record({
      tenantId,
      projectId,
      ...dto,
    });
  }

  @Get('trend')
  trend(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('days') days?: string,
    @Query('agentId') agentId?: string,
  ) {
    return this.deflection.tenantTrend({
      tenantId,
      projectId,
      days: days ? Number(days) : 30,
      agentId,
    });
  }

  @Get('leaderboard')
  leaderboard(@Param('tenantId') tenantId: string, @Query('days') days?: string) {
    return this.deflection.leaderboard(tenantId, days ? Number(days) : 30);
  }

  @Get('handoff-reasons')
  handoffReasons(@Param('tenantId') tenantId: string, @Query('days') days?: string) {
    return this.deflection.handoffReasons(tenantId, days ? Number(days) : 30);
  }
}

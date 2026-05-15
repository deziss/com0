import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { ChaosService, type FaultKind } from './chaos.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class ScheduleDto {
  @IsOptional() @IsUUID() projectId?: string;
  @IsIn(['BREAKER_OPEN', 'AUTH_FAIL', 'LATENCY', 'RATE_LIMIT']) faultKind!: FaultKind;
  @IsString() targetChannel!: string;
  @IsString() targetProvider!: string;
  @IsOptional() @IsObject() faultParams?: Record<string, unknown>;
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}T/) scheduledStart!: string;
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}T/) scheduledEnd!: string;
  @IsOptional() @IsUrl({ require_tld: false }) runbookLink?: string;
}

class AbortDto {
  @IsString() @MaxLength(500) reason!: string;
}

@ApiTags('chaos')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/chaos-exercises')
export class ChaosController {
  constructor(private readonly chaos: ChaosService) {}

  @Get()
  @ApiOperation({ summary: 'List chaos exercises (recent first).' })
  list(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.chaos.list(tenantId, limit ? Number(limit) : undefined);
  }

  @Post()
  @Audit('chaos.schedule', { resourceType: 'ChaosExercise' })
  @ApiOperation({
    summary:
      'Schedule a controlled fault injection on a (channel, provider). Window ≤ 30 min, ' +
      'one active per tenant. The dispatcher reads the active fault per send + the routing ' +
      'optimizer re-ranks providers as the breaker opens.',
  })
  schedule(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: ScheduleDto,
  ) {
    const user = req.user as { id: string };
    return this.chaos.schedule({ tenantId, ...dto, requestedBy: user.id });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.chaos.get(tenantId, id);
  }

  @Get(':id/observations')
  observations(@Param('id') id: string) {
    return this.chaos.observations(id);
  }

  @Post(':id/abort')
  @HttpCode(200)
  @Audit('chaos.abort', { resourceType: 'ChaosExercise' })
  abort(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: AbortDto,
  ) {
    return this.chaos.abort({ tenantId, id, reason: dto.reason });
  }
}

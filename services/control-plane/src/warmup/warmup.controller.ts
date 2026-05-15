import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { WarmupService } from './warmup.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class StartDto {
  @IsOptional() @IsInt() @Min(1) @Max(10_000_000) ceilingOverride?: number;
}

class SetCeilingDto {
  @IsOptional() @IsInt() @Min(1) @Max(10_000_000) ceiling?: number | null;
}

@ApiTags('warmup')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/senders/:senderId/warmup')
export class WarmupController {
  constructor(private readonly warmup: WarmupService) {}

  @Get()
  @ApiOperation({
    summary:
      'Current warmup plan for a sender — day index, daily cap, sent today, remaining today, ' +
      'expected complete date.',
  })
  get(@Param('tenantId') tenantId: string, @Param('senderId') senderId: string) {
    return this.warmup.getPlan(tenantId, senderId);
  }

  @Post('start')
  @HttpCode(200)
  @Audit('sender.warmup_start', { resourceType: 'SenderIdentity' })
  @ApiOperation({ summary: 'Start the standard 30-day warmup curve.' })
  start(
    @Param('tenantId') tenantId: string,
    @Param('senderId') senderId: string,
    @Body() dto: StartDto,
  ) {
    return this.warmup.start(tenantId, senderId, dto.ceilingOverride);
  }

  @Post('pause')
  @HttpCode(200)
  @Audit('sender.warmup_pause', { resourceType: 'SenderIdentity' })
  pause(@Param('tenantId') tenantId: string, @Param('senderId') senderId: string) {
    return this.warmup.pause(tenantId, senderId);
  }

  @Post('resume')
  @HttpCode(200)
  @Audit('sender.warmup_resume', { resourceType: 'SenderIdentity' })
  resume(@Param('tenantId') tenantId: string, @Param('senderId') senderId: string) {
    return this.warmup.resume(tenantId, senderId);
  }

  @Post('reset')
  @HttpCode(200)
  @Audit('sender.warmup_reset', { resourceType: 'SenderIdentity' })
  @ApiOperation({
    summary:
      'Panic button — rewind to day 1 and pause. Use this when bounce / complaint signals spike ' +
      'mid-warmup; fix the underlying issue, then `start` again.',
  })
  reset(@Param('tenantId') tenantId: string, @Param('senderId') senderId: string) {
    return this.warmup.reset(tenantId, senderId);
  }

  @Post('ceiling')
  @HttpCode(200)
  @Audit('sender.warmup_ceiling', { resourceType: 'SenderIdentity' })
  @ApiOperation({ summary: 'Cap the curve at a custom max daily volume — useful on tight plan tiers.' })
  setCeiling(
    @Param('tenantId') tenantId: string,
    @Param('senderId') senderId: string,
    @Body() dto: SetCeilingDto,
  ) {
    return this.warmup.setCeiling(tenantId, senderId, dto.ceiling ?? null);
  }
}

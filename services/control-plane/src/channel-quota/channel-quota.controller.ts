import {
  Body,
  Controller,
  Get,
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
  IsInt,
  IsOptional,
  IsUUID,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  ChannelQuotaService,
  type Channel,
  type OveragePolicy,
  type PeriodKind,
} from './channel-quota.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class UpsertAllocationDto {
  @IsOptional() @IsUUID() projectId?: string;
  @IsIn(['SMS', 'EMAIL', 'WHATSAPP', 'RCS', 'VOICE', 'PUSH', 'SOCIAL_DM']) channel!: Channel;
  @IsInt() @Min(0) periodCapacity!: number;
  @IsOptional() @IsIn(['DAILY', 'WEEKLY', 'MONTHLY', 'ROLLING_30D']) periodKind?: PeriodKind;
  @IsOptional() @IsIn(['HARD_BLOCK', 'SOFT_ALERT', 'BURST_10', 'BURST_25', 'BURST_50'])
  overagePolicy?: OveragePolicy;
}

class ReserveDto {
  @IsOptional() @IsUUID() projectId?: string;
  @IsIn(['SMS', 'EMAIL', 'WHATSAPP', 'RCS', 'VOICE', 'PUSH', 'SOCIAL_DM']) channel!: Channel;
  @IsOptional() @IsInt() @Min(1) units?: number;
}

class ReleaseDto {
  @IsUUID() allocationId!: string;
  @IsInt() @Min(1) units!: number;
}

@ApiTags('channel-quota')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/channel-quota')
export class ChannelQuotaController {
  constructor(private readonly quota: ChannelQuotaService) {}

  @Get()
  list(@Param('tenantId') tenantId: string, @Query('channel') channel?: Channel) {
    return this.quota.list({ tenantId, channel });
  }

  @Post('allocations')
  @Audit('channel_quota.upsert', { resourceType: 'ChannelQuotaAllocation' })
  upsert(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: UpsertAllocationDto,
  ) {
    const user = req.user as { id: string };
    return this.quota.upsertAllocation({ tenantId, ...dto, createdBy: user.id });
  }

  @Post('reserve')
  @ApiOperation({
    summary:
      'Atomic reserve. Project-specific allocation wins over tenant-wide ' +
      'fallback. No allocation = unlimited (this module). Concurrency-safe ' +
      'via single UPDATE with WHERE ceiling check.',
  })
  reserve(@Param('tenantId') tenantId: string, @Body() dto: ReserveDto) {
    return this.quota.reserve({ tenantId, ...dto });
  }

  @Post('release')
  release(@Body() dto: ReleaseDto) {
    return this.quota.release(dto);
  }

  @Get('status')
  status(@Param('tenantId') tenantId: string) {
    return this.quota.tenantStatus(tenantId);
  }
}

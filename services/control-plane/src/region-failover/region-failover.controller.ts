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
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import {
  RegionFailoverService,
  type PlanStatus,
} from './region-failover.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class ProposeDto {
  @IsString() @MaxLength(40) sourceRegion!: string;
  @IsString() @MaxLength(40) targetRegion!: string;
  @IsString() @MaxLength(1000) reason!: string;
  @IsOptional() @IsIn(['MANUAL', 'AUTO_PROPOSED']) triggerSource?: 'MANUAL' | 'AUTO_PROPOSED';
  @IsOptional() @IsArray() services?: string[];
  @IsOptional() @IsString() notes?: string;
}

class RejectDto {
  @IsString() @MaxLength(1000) reason!: string;
}

class CompleteStepDto {
  @IsBoolean() ok!: boolean;
  @IsOptional() @IsString() error?: string;
}

class RollbackDto {
  @IsString() @MaxLength(1000) reason!: string;
}

@ApiTags('region-failover')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/region-failover')
export class RegionFailoverController {
  constructor(private readonly failover: RegionFailoverService) {}

  @Get('plans')
  list(
    @Query('status') status?: PlanStatus,
    @Query('sourceRegion') sourceRegion?: string,
  ) {
    return this.failover.list({ status, sourceRegion });
  }

  @Get('plans/:id')
  get(@Param('id') id: string) {
    return this.failover.get(id);
  }

  @Post('plans')
  @Audit('region_failover.propose', { resourceType: 'RegionFailoverPlan' })
  @ApiOperation({
    summary:
      'Propose a region failover plan. Captures the moveable + pinned ' +
      'tenant lists at proposal time so the approver sees a stable picture.',
  })
  propose(@Body() dto: ProposeDto, @Req() req: Request) {
    return this.failover.propose({
      ...dto,
      proposedBy: (req.user as any)?.id ?? null,
    });
  }

  @Post('plans/:id/approve')
  @Audit('region_failover.approve', { resourceType: 'RegionFailoverPlan' })
  approve(@Param('id') id: string, @Req() req: Request) {
    return this.failover.approve(id, (req.user as any)?.id ?? 'unknown');
  }

  @Post('plans/:id/reject')
  @Audit('region_failover.reject', { resourceType: 'RegionFailoverPlan' })
  reject(@Param('id') id: string, @Body() dto: RejectDto) {
    return this.failover.reject(id, dto.reason);
  }

  @Post('plans/:id/start')
  @Audit('region_failover.start', { resourceType: 'RegionFailoverPlan' })
  @ApiOperation({
    summary: 'Begin executing an APPROVED plan. Seeds the step rows the runner consumes.',
  })
  start(@Param('id') id: string) {
    return this.failover.start(id);
  }

  @Post('plans/:id/rollback')
  @Audit('region_failover.rollback', { resourceType: 'RegionFailoverPlan' })
  rollback(@Param('id') id: string, @Body() dto: RollbackDto) {
    return this.failover.rollback(id, dto.reason);
  }

  @Get('plans/:id/steps')
  listSteps(@Param('id') id: string) {
    return this.failover.listSteps(id);
  }

  @Post('steps/:stepId/complete')
  @HttpCode(204)
  @ApiOperation({ summary: 'Failover runner reports step completion (success or failure).' })
  async completeStep(
    @Param('stepId') stepId: string,
    @Body() dto: CompleteStepDto,
  ) {
    await this.failover.completeStep(stepId, dto.ok, dto.error);
  }
}

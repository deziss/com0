import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import type { Request } from 'express';
import {
  ConversionFunnelsService,
  type FunnelStep,
} from './conversion-funnels.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateFunnelDto {
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsArray() @ArrayMinSize(2) steps!: FunnelStep[];
}

class ToggleDto {
  @IsBoolean() enabled!: boolean;
}

class StartRunDto {
  @IsOptional() @IsUUID() campaignId?: string;
  @IsString() windowStart!: string;
  @IsString() windowEnd!: string;
}

@ApiTags('conversion-funnels')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/funnels')
export class ConversionFunnelsController {
  constructor(private readonly funnels: ConversionFunnelsService) {}

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.funnels.list({ tenantId, projectId });
  }

  @Post()
  @Audit('conversion_funnel.create', { resourceType: 'ConversionFunnel' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateFunnelDto,
  ) {
    const user = req.user as { id: string };
    return this.funnels.createFunnel({
      tenantId,
      projectId,
      ...dto,
      createdBy: user.id,
    });
  }

  @Post(':id/toggle')
  @Audit('conversion_funnel.toggle', { resourceType: 'ConversionFunnel' })
  toggle(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ToggleDto,
  ) {
    return this.funnels.setEnabled({ tenantId, funnelId: id, enabled: dto.enabled });
  }

  @Post(':id/runs')
  @ApiOperation({
    summary:
      'Queue a funnel run over a campaign + time window. A worker picks ' +
      'the run up and materializes per-step counts. Drop-off % between ' +
      'steps is computed at read time.',
  })
  @Audit('conversion_funnel.run.start', { resourceType: 'ConversionFunnelRun' })
  startRun(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('id') funnelId: string,
    @Body() dto: StartRunDto,
  ) {
    const user = req.user as { id: string };
    return this.funnels.startRun({
      tenantId,
      funnelId,
      ...dto,
      triggeredBy: user.id,
    });
  }

  @Get(':id/runs')
  listRuns(@Param('id') id: string) {
    return this.funnels.listRuns(id);
  }

  @Get('runs/:runId/results')
  results(@Param('runId') runId: string) {
    return this.funnels.runResults(runId);
  }
}

// Template experiment endpoints. Mounted under the existing template
// route so the dashboard's editor can fetch + control experiments
// alongside the variants surface.

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ExperimentService } from './experiment.service.js';
import { Audit } from '../../audit/audit.interceptor.js';

class ArmDto {
  @IsString() versionId!: string;
  @IsString() label!: string;
  @IsInt() @Min(0) @Max(100) weight!: number;
}

class CreateExperimentDto {
  @ValidateNested({ each: true }) @Type(() => ArmDto)
  @ArrayMinSize(2)
  @ArrayMaxSize(8)
  arms!: ArmDto[];
  @IsOptional() @IsIn(['DELIVERED', 'READ', 'CLICKED']) goalMetric?: 'DELIVERED' | 'READ' | 'CLICKED';
  @IsOptional() @IsInt() @Min(50) minSamplesPerArm?: number;
  @IsOptional() @IsNumber() @Min(0.5) @Max(0.999) winnerThreshold?: number;
}

@ApiTags('experiments')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/templates/:templateId/experiment')
export class ExperimentController {
  constructor(private readonly experiments: ExperimentService) {}

  @Get()
  @ApiOperation({
    summary:
      'Get the experiment for this template, including per-arm counters + ' +
      'latest Bayesian probability-of-best. Returns null when no experiment exists.',
  })
  get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.experiments.get(tenantId, projectId, templateId);
  }

  @Post()
  @Audit('experiment.create', { resourceType: 'TemplateExperiment' })
  @ApiOperation({
    summary:
      'Create or replace an experiment. Replacing zeroes the per-arm counters — ' +
      'comparing across changed variants is meaningless.',
  })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Body() dto: CreateExperimentDto,
  ) {
    return this.experiments.create(tenantId, projectId, templateId, dto);
  }

  @Post('pause')
  @HttpCode(200)
  @Audit('experiment.pause', { resourceType: 'TemplateExperiment' })
  pause(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.experiments.transition(tenantId, projectId, templateId, 'PAUSED');
  }

  @Post('resume')
  @HttpCode(200)
  @Audit('experiment.resume', { resourceType: 'TemplateExperiment' })
  resume(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.experiments.transition(tenantId, projectId, templateId, 'RUNNING');
  }

  @Post('archive')
  @HttpCode(200)
  @Audit('experiment.archive', { resourceType: 'TemplateExperiment' })
  archive(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.experiments.transition(tenantId, projectId, templateId, 'ARCHIVED');
  }

  @Post('arms/:armId/declare-winner')
  @HttpCode(200)
  @Audit('experiment.pick_winner', { resourceType: 'TemplateExperiment' })
  @ApiOperation({
    summary:
      'Manually call a winner. Activates the arm\'s version on the parent template ' +
      'and flips the experiment to DECIDED. Useful when an arm is clearly broken.',
  })
  pickWinner(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Param('armId') armId: string,
  ) {
    return this.experiments.pickWinner(tenantId, projectId, templateId, armId);
  }
}

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import {
  AbExperimentsService,
  type ExperimentStatus,
  type PrimaryMetric,
} from './ab-experiments.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateExperimentDto {
  @IsString() projectId!: string;
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsString() channel!: string;
  @IsOptional() @IsIn(['open_rate','click_rate','conversion_rate','unsubscribe_rate','reply_rate','revenue_per_message'])
  primaryMetric?: PrimaryMetric;
  @IsOptional() @IsNumber() @Min(0.5) @Max(1) winThreshold?: number;
  @IsOptional() @IsInt() @Min(10) minSample?: number;
  @IsOptional() @IsNumber() @Min(1) @Max(100) trafficPct?: number;
}

class AddVariantDto {
  @IsString() name!: string;
  @IsOptional() @IsUUID() templateId?: string;
  @IsNumber() @Min(0) @Max(100) trafficShare!: number;
  @IsOptional() isControl?: boolean;
}

class ConcludeDto {
  @IsOptional() @IsUUID() winnerVariantId?: string;
}

class RecordResultDto {
  @IsUUID() variantId!: string;
  @IsOptional() @IsInt() @Min(0) sends?: number;
  @IsOptional() @IsInt() @Min(0) deliveries?: number;
  @IsOptional() @IsInt() @Min(0) opens?: number;
  @IsOptional() @IsInt() @Min(0) clicks?: number;
  @IsOptional() @IsInt() @Min(0) conversions?: number;
  @IsOptional() @IsInt() @Min(0) unsubscribes?: number;
  @IsOptional() @IsInt() @Min(0) revenueCents?: number;
}

class EnrollDto {
  @IsUUID() contactId!: string;
}

@ApiTags('ab-experiments')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/ab-experiments')
export class AbExperimentsController {
  constructor(private readonly svc: AbExperimentsService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId: string,
    @Query('status') status?: ExperimentStatus,
  ) {
    return this.svc.listExperiments(tenantId, projectId, status);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.getExperiment(tenantId, id);
  }

  @Post()
  @Audit('ab_experiment.create', { resourceType: 'AbExperiment' })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateExperimentDto) {
    return this.svc.createExperiment({ tenantId, ...dto });
  }

  @Post(':id/start')
  @HttpCode(200)
  @Audit('ab_experiment.start', { resourceType: 'AbExperiment' })
  start(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.start(tenantId, id);
  }

  @Post(':id/pause')
  @HttpCode(200)
  @Audit('ab_experiment.pause', { resourceType: 'AbExperiment' })
  pause(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.pause(tenantId, id);
  }

  @Post(':id/conclude')
  @HttpCode(200)
  @Audit('ab_experiment.conclude', { resourceType: 'AbExperiment' })
  @ApiOperation({ summary: 'Conclude experiment. Optionally force a winner; otherwise auto-picks by win_probability.' })
  conclude(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ConcludeDto,
  ) {
    return this.svc.conclude(tenantId, id, dto.winnerVariantId);
  }

  // ---------- Variants -----------------------------------------------------

  @Get(':id/variants')
  listVariants(@Param('id') id: string) {
    return this.svc.listVariants(id);
  }

  @Post(':id/variants')
  @Audit('ab_experiment.variant.add', { resourceType: 'AbVariant' })
  addVariant(@Param('id') experimentId: string, @Body() dto: AddVariantDto) {
    return this.svc.addVariant({ experimentId, ...dto });
  }

  // ---------- Enrollment ---------------------------------------------------

  @Post(':id/enroll')
  @HttpCode(200)
  @ApiOperation({ summary: 'Deterministically assign a contact to a variant. Idempotent.' })
  enroll(@Param('id') experimentId: string, @Body() dto: EnrollDto) {
    return this.svc.enroll(experimentId, dto.contactId);
  }
}

// ---------- Internal: result ingestion -----------------------------------

@ApiTags('ab-experiments')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/ab-experiments')
export class AbExperimentsInternalController {
  constructor(private readonly svc: AbExperimentsService) {}

  @Post('results')
  @HttpCode(204)
  @ApiOperation({ summary: 'Analytics worker: increment variant counters + recompute win probabilities.' })
  async recordResult(@Body() dto: RecordResultDto) {
    await this.svc.recordResult(dto);
  }
}

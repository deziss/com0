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
import { IsString, IsUUID } from 'class-validator';
import type { Request } from 'express';
import { AbResultsService } from './ab-results.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class StartRunDto {
  @IsUUID() experimentId!: string;
  @IsString() metricKey!: string;
  @IsString() windowStart!: string;
  @IsString() windowEnd!: string;
}

@ApiTags('ab-results')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/ab-results')
export class AbResultsController {
  constructor(private readonly results: AbResultsService) {}

  @Post('runs')
  @ApiOperation({
    summary:
      'Queue a results computation for an experiment over a metric. The ' +
      'worker rolls up per-variant conversion rate, runs Bayesian P(best) ' +
      'via Monte Carlo from the beta-binomial posterior, and stamps a ' +
      'winner. No frequentist minimum-sample-size gymnastics.',
  })
  @Audit('ab_result.run.start', { resourceType: 'AbResultRun' })
  startRun(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: StartRunDto,
  ) {
    const user = req.user as { id: string };
    return this.results.startRun({ tenantId, ...dto, triggeredBy: user.id });
  }

  @Get('runs/:runId')
  get(@Param('runId') runId: string) {
    return this.results.getRun(runId);
  }

  @Get('experiments/:experimentId/runs')
  runs(@Param('experimentId') experimentId: string) {
    return this.results.listRuns(experimentId);
  }

  @Get('runs/:runId/variants')
  variants(@Param('runId') runId: string) {
    return this.results.results(runId);
  }
}

import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { AgentEvalsService } from './agent-evals.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateSuiteDto {
  @IsUUID() projectId!: string;
  @IsUUID() agentId!: string;
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(1) threshold?: number;
}

class UpdateThresholdDto {
  @IsNumber() @Min(0) @Max(1) threshold!: number;
}

class AddCaseDto {
  @IsString() name!: string;
  @IsObject() inputJson!: Record<string, unknown>;
  @IsObject() rubricJson!: Record<string, unknown>;
  @IsOptional() @IsNumber() @Min(0) @Max(10) weight?: number;
}

class StartRunDto {
  @IsString() agentVersion!: string;
  @IsString() triggeredBy!: string;
  @IsOptional() @IsString() pullRequest?: string;
}

class RecordResultDto {
  @IsUUID() caseId!: string;
  @IsBoolean() passed!: boolean;
  @IsNumber() @Min(0) @Max(1) score!: number;
  @IsOptional() @IsObject() outputJson?: Record<string, unknown>;
  @IsOptional() @IsObject() rubricDiff?: Record<string, unknown>;
  @IsOptional() @IsInt() @Min(0) durationMs?: number;
}

class ErrorRunDto {
  @IsString() error!: string;
}

@ApiTags('agent-evals')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/agent-evals')
export class AgentEvalsController {
  constructor(private readonly evals: AgentEvalsService) {}

  @Post('suites')
  @Audit('agent_eval.suite.create', { resourceType: 'AgentEvalSuite' })
  createSuite(@Param('tenantId') tenantId: string, @Body() dto: CreateSuiteDto) {
    return this.evals.createSuite({ tenantId, ...dto });
  }

  @Get('suites')
  listSuites(@Param('tenantId') tenantId: string, @Query('agentId') agentId?: string) {
    return this.evals.listSuites(tenantId, agentId);
  }

  @Post('suites/:suiteId/threshold')
  @Audit('agent_eval.suite.threshold', { resourceType: 'AgentEvalSuite' })
  updateThreshold(
    @Param('tenantId') tenantId: string,
    @Param('suiteId') suiteId: string,
    @Body() dto: UpdateThresholdDto,
  ) {
    return this.evals.updateThreshold({ tenantId, suiteId, threshold: dto.threshold });
  }

  @Post('suites/:suiteId/cases')
  @Audit('agent_eval.case.add', { resourceType: 'AgentEvalCase' })
  addCase(
    @Param('tenantId') tenantId: string,
    @Param('suiteId') suiteId: string,
    @Body() dto: AddCaseDto,
  ) {
    return this.evals.addCase({ tenantId, suiteId, ...dto });
  }

  @Get('suites/:suiteId/cases')
  listCases(@Param('suiteId') suiteId: string) {
    return this.evals.listCases(suiteId);
  }

  @Delete('cases/:caseId')
  @Audit('agent_eval.case.delete', { resourceType: 'AgentEvalCase' })
  deleteCase(@Param('tenantId') tenantId: string, @Param('caseId') caseId: string) {
    return this.evals.deleteCase({ tenantId, caseId });
  }

  @Post('suites/:suiteId/runs')
  @ApiOperation({
    summary:
      'Start an eval run. CI calls this from a PR check; the external runner ' +
      'POSTs case results back, then finalizes via /finish.',
  })
  @Audit('agent_eval.run.start', { resourceType: 'AgentEvalRun' })
  startRun(
    @Param('tenantId') tenantId: string,
    @Param('suiteId') suiteId: string,
    @Body() dto: StartRunDto,
  ) {
    return this.evals.startRun({ tenantId, suiteId, ...dto });
  }

  @Post('runs/:runId/results')
  recordResult(
    @Param('tenantId') tenantId: string,
    @Param('runId') runId: string,
    @Body() dto: RecordResultDto,
  ) {
    return this.evals.recordResult({ tenantId, runId, ...dto });
  }

  @Post('runs/:runId/finish')
  @Audit('agent_eval.run.finish', { resourceType: 'AgentEvalRun' })
  finishRun(@Param('tenantId') tenantId: string, @Param('runId') runId: string) {
    return this.evals.finishRun({ tenantId, runId });
  }

  @Post('runs/:runId/error')
  @Audit('agent_eval.run.error', { resourceType: 'AgentEvalRun' })
  errorRun(
    @Param('tenantId') tenantId: string,
    @Param('runId') runId: string,
    @Body() dto: ErrorRunDto,
  ) {
    return this.evals.errorRun({ tenantId, runId, error: dto.error });
  }

  @Get('suites/:suiteId/runs')
  listRuns(@Param('suiteId') suiteId: string) {
    return this.evals.listRuns(suiteId);
  }

  @Get('runs/:runId')
  getRun(@Param('runId') runId: string) {
    return this.evals.getRun(runId);
  }

  @Get('runs/:runId/results')
  listResults(@Param('runId') runId: string) {
    return this.evals.listResults(runId);
  }
}

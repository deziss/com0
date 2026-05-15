// Agent eval suite endpoints. Mounted on the existing agent module so
// the dashboard editor can manage suites alongside the prompt + tools.

import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsNotEmptyObject,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { AgentEvalService, type EvalRubric } from './eval.service.js';
import { Audit } from '../../audit/audit.interceptor.js';

class CreateSuiteDto {
  @IsUUID() agentId!: string;
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(1) threshold?: number;
}

class AddCaseDto {
  @IsString() name!: string;
  @IsObject() @IsNotEmptyObject() inputJson!: Record<string, unknown>;
  @IsObject() @IsNotEmptyObject() rubricJson!: EvalRubric;
  @IsOptional() @IsNumber() @Min(0) @Max(10) weight?: number;
}

class RunSuiteDto {
  @IsOptional() @IsIn(['manual', 'ci', 'pr-check']) triggeredBy?: 'manual' | 'ci' | 'pr-check';
  @IsOptional() @IsString() pullRequest?: string;
}

@ApiTags('agent-evals')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/agent-evals')
export class AgentEvalController {
  constructor(private readonly evals: AgentEvalService) {}

  @Get('suites')
  @ApiOperation({ summary: 'List eval suites in this project, with their cases.' })
  listSuites(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.evals.listSuites(tenantId, projectId);
  }

  @Post('suites')
  @Audit('agent_eval.create_suite', { resourceType: 'AgentEvalSuite' })
  @ApiOperation({
    summary:
      'Create an eval suite for an agent. The suite is just a name + threshold; add cases ' +
      'individually via /suites/:id/cases.',
  })
  createSuite(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateSuiteDto,
  ) {
    return this.evals.createSuite({ tenantId, projectId, ...dto });
  }

  @Get('suites/:suiteId')
  @ApiOperation({ summary: 'Fetch a suite, including all its cases.' })
  getSuite(@Param('tenantId') tenantId: string, @Param('suiteId') suiteId: string) {
    return this.evals.getSuite(tenantId, suiteId);
  }

  @Post('suites/:suiteId/cases')
  @Audit('agent_eval.add_case', { resourceType: 'AgentEvalSuite' })
  @ApiOperation({
    summary:
      'Add a case to a suite. The rubric is intentionally simple: must-contain / must-not-' +
      'contain / tool-call-equals / weighted-substring scoring.',
  })
  addCase(
    @Param('tenantId') tenantId: string,
    @Param('suiteId') suiteId: string,
    @Body() dto: AddCaseDto,
  ) {
    return this.evals.addCase(tenantId, suiteId, dto);
  }

  @Post('suites/:suiteId/run')
  @Audit('agent_eval.run', { resourceType: 'AgentEvalSuite' })
  @ApiOperation({
    summary:
      'Run a suite against the current agent version. Records every case result, the model ' +
      'output, and the rubric diff so failures are replayable.',
  })
  run(
    @Param('tenantId') tenantId: string,
    @Param('suiteId') suiteId: string,
    @Body() dto: RunSuiteDto,
  ) {
    return this.evals.run(tenantId, suiteId, dto.triggeredBy ?? 'manual', dto.pullRequest);
  }

  @Get('suites/:suiteId/runs')
  @ApiOperation({ summary: 'Run history for a suite — latest first.' })
  listRuns(
    @Param('tenantId') tenantId: string,
    @Param('suiteId') suiteId: string,
    @Query('limit') limit?: string,
  ) {
    return this.evals.listRuns(tenantId, suiteId, limit ? Number(limit) : undefined);
  }

  @Get('runs/:runId')
  @ApiOperation({ summary: 'Fetch a single run, including per-case results + rubric diffs.' })
  getRun(@Param('tenantId') tenantId: string, @Param('runId') runId: string) {
    return this.evals.getRun(tenantId, runId);
  }
}

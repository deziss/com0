import { Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { WorkflowRunsService } from './runs.service.js';
import { Audit } from '../../audit/audit.interceptor.js';

@ApiTags('workflows')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/workflow-runs')
export class WorkflowRunsController {
  constructor(private readonly runs: WorkflowRunsService) {}

  @Get()
  @ApiOperation({ summary: 'List workflow runs — most recent first.' })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('workflowId') workflowId?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    return this.runs.list(tenantId, projectId, {
      workflowId,
      status,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get(':runId')
  get(@Param('tenantId') tenantId: string, @Param('runId') runId: string) {
    return this.runs.get(tenantId, runId);
  }

  @Get(':runId/steps')
  @ApiOperation({
    summary:
      'Step-level trace for a run — input + output blobs, durations, errors. Backs the ' +
      'flame-graph view in the dashboard\'s workflow detail page.',
  })
  steps(@Param('tenantId') tenantId: string, @Param('runId') runId: string) {
    return this.runs.steps(tenantId, runId);
  }

  @Get('metrics/by-workflow/:workflowId')
  @ApiOperation({
    summary:
      'Aggregate metrics for a workflow over the last `days` days — total / completed / ' +
      'failed counts, p50/p95 duration. Single-query roll-up so the dashboard stays snappy.',
  })
  metrics(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('workflowId') workflowId: string,
    @Query('days') days?: string,
  ) {
    return this.runs.metrics(tenantId, projectId, workflowId, days ? Number(days) : 7);
  }

  @Post(':runId/replay')
  @HttpCode(202)
  @Audit('workflow.replay_run', { resourceType: 'WorkflowRun' })
  @ApiOperation({
    summary:
      'Replay a finished run. Clones the trigger payload onto a fresh run with ' +
      '`parentRunId` pointing at the original; the runtime picks it up immediately.',
  })
  replay(
    @Param('tenantId') tenantId: string,
    @Param('runId') runId: string,
  ) {
    return this.runs.replay({ tenantId, runId });
  }
}

// Workflow CRUD + manual trigger.
//
// Workflows are JSON DSL graphs (nodes = triggers/conditions/actions, edges
// = connections) authored in the dashboard's React Flow editor and
// executed by the workflow-runtime service via Temporal. The control plane
// owns the catalog (Workflow + WorkflowVersion rows) and the trigger API;
// the runtime service polls/listens for new runs.

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateWorkflowDto {
  @IsString() @Matches(/^[a-z0-9][a-z0-9_-]{1,60}[a-z0-9]$/) slug!: string;
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(280) description?: string;
  @IsObject() dsl!: Record<string, unknown>;
  @IsOptional() @IsObject() triggers?: Record<string, unknown>;
}

class UpdateWorkflowDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsObject() dsl?: Record<string, unknown>;
  @IsOptional() @IsObject() triggers?: Record<string, unknown>;
  @IsOptional() @IsIn(['DRAFT', 'PUBLISHED', 'ARCHIVED']) status?: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  @IsOptional() @IsBoolean() activate?: boolean;
}

class TriggerDto {
  @IsObject() input!: Record<string, unknown>;
  @IsOptional() @IsString() triggerSource?: string;
}

@ApiTags('workflows')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/workflows')
export class WorkflowController {
  constructor(private readonly prisma: PrismaService) {}

  @Post()
  @Audit('workflow.create', { resourceType: 'Workflow' })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateWorkflowDto,
  ) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!project) throw new BadRequestException('project not found in tenant');

    return this.prisma.$transaction(async (tx) => {
      const wf = await tx.workflow.create({
        data: {
          tenantId,
          projectId,
          slug: dto.slug,
          name: dto.name,
          description: dto.description,
          status: 'DRAFT',
          triggersJson: (dto.triggers as object) ?? undefined,
        },
      });
      const version = await tx.workflowVersion.create({
        data: { workflowId: wf.id, version: 1, dslJson: dto.dsl as object },
      });
      return tx.workflow.update({
        where: { id: wf.id },
        data: { activeVersionId: version.id },
        include: { versions: true },
      });
    });
  }

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('status') status?: string,
  ) {
    return this.prisma.workflow.findMany({
      where: { tenantId, projectId, ...(status ? { status: status as never } : {}) },
      orderBy: { updatedAt: 'desc' },
      include: { versions: { orderBy: { version: 'desc' }, take: 5 } },
    });
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const wf = await this.prisma.workflow.findFirst({
      where: { id, tenantId, projectId },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
    if (!wf) throw new BadRequestException('workflow not found');
    return wf;
  }

  @Patch(':id')
  @Audit('workflow.update', { resourceType: 'Workflow', resourceIdParam: 'id' })
  async update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateWorkflowDto,
  ) {
    const existing = await this.prisma.workflow.findFirst({
      where: { id, tenantId, projectId },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!existing) throw new BadRequestException('workflow not found');

    return this.prisma.$transaction(async (tx) => {
      let activeVersionId = existing.activeVersionId;
      if (dto.dsl) {
        const next = (existing.versions[0]?.version ?? 0) + 1;
        const version = await tx.workflowVersion.create({
          data: { workflowId: existing.id, version: next, dslJson: dto.dsl as object },
        });
        if (dto.activate !== false) activeVersionId = version.id;
      }
      return tx.workflow.update({
        where: { id },
        data: {
          name: dto.name ?? existing.name,
          description: dto.description ?? existing.description,
          triggersJson: (dto.triggers as object) ?? undefined,
          status: dto.status ?? existing.status,
          activeVersionId,
        },
      });
    });
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('workflow.archive', { resourceType: 'Workflow', resourceIdParam: 'id' })
  async archive(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const wf = await this.prisma.workflow.findFirst({ where: { id, tenantId, projectId } });
    if (!wf) throw new BadRequestException('workflow not found');
    await this.prisma.workflow.update({ where: { id }, data: { status: 'ARCHIVED' } });
  }

  @Post(':id/trigger')
  @Audit('workflow.trigger', { resourceType: 'Workflow', resourceIdParam: 'id' })
  @ApiOperation({
    summary:
      'Manually trigger a workflow run. Returns the WorkflowRun id; the workflow-runtime ' +
      'worker drives execution via Temporal.',
  })
  async trigger(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: TriggerDto,
  ) {
    const wf = await this.prisma.workflow.findFirst({
      where: { id, tenantId, projectId, status: 'PUBLISHED' },
    });
    if (!wf) throw new BadRequestException('workflow not found or not published');
    const tempID = `wf-${id}-${Date.now()}`;
    return this.prisma.workflowRun.create({
      data: {
        tenantId,
        projectId,
        workflowId: id,
        workflowVersionId: wf.activeVersionId,
        temporalWorkflowId: tempID,
        status: 'RUNNING',
        triggerSource: dto.triggerSource ?? 'manual',
        triggerJson: dto.input as object,
        inputJson: dto.input as object,
      },
    });
  }

  @Get(':id/runs')
  runs(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 50), 1), 200);
    return this.prisma.workflowRun.findMany({
      where: { workflowId: id, tenantId, projectId },
      orderBy: { startedAt: 'desc' },
      take: limit,
    });
  }
}

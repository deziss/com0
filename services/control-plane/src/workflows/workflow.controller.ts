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
    const projectRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM projects
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      projectId, tenantId,
    );
    if (!projectRows[0]) throw new BadRequestException('project not found in tenant');

    return this.prisma.$transaction(async (tx) => {
      const [wf] = await tx.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO workflows
           (tenant_id, project_id, slug, name, description, status, triggers_json)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'DRAFT', $6::jsonb)
         RETURNING id`,
        tenantId,
        projectId,
        dto.slug,
        dto.name,
        dto.description ?? null,
        dto.triggers ? JSON.stringify(dto.triggers) : null,
      );
      const [version] = await tx.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO workflow_versions (workflow_id, version, dsl_json)
         VALUES ($1::uuid, 1, $2::jsonb)
         RETURNING id`,
        wf!.id,
        JSON.stringify(dto.dsl),
      );
      await tx.$executeRawUnsafe(
        `UPDATE workflows SET active_version_id = $2::uuid, updated_at = now() WHERE id = $1::uuid`,
        wf!.id,
        version!.id,
      );
      return tx.$queryRawUnsafe(
        `SELECT w.*, COALESCE(
           (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
            FROM workflow_versions v WHERE v.workflow_id = w.id), '[]'::jsonb
         ) AS versions
         FROM workflows w WHERE w.id = $1::uuid`,
        wf!.id,
      );
    });
  }

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('status') status?: string,
  ) {
    const params: unknown[] = [tenantId, projectId];
    let statusClause = '';
    if (status) {
      params.push(status);
      statusClause = ` AND status = $${params.length}`;
    }
    return this.prisma.$queryRawUnsafe(
      `SELECT w.*, COALESCE(
         (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
          FROM (SELECT * FROM workflow_versions WHERE workflow_id = w.id
                ORDER BY version DESC LIMIT 5) v), '[]'::jsonb
       ) AS versions
       FROM workflows w
       WHERE w.tenant_id = $1::uuid AND w.project_id = $2::uuid${statusClause}
       ORDER BY w.updated_at DESC`,
      ...params,
    );
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT w.*, COALESCE(
         (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
          FROM workflow_versions v WHERE v.workflow_id = w.id), '[]'::jsonb
       ) AS versions
       FROM workflows w
       WHERE w.id = $1::uuid AND w.tenant_id = $2::uuid AND w.project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('workflow not found');
    return rows[0];
  }

  @Patch(':id')
  @Audit('workflow.update', { resourceType: 'Workflow', resourceIdParam: 'id' })
  async update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateWorkflowDto,
  ) {
    type ExistingRow = {
      id: string; name: string; description: string | null; status: string;
      active_version_id: string | null; latest_version: number | null;
    };
    const existingRows = await this.prisma.$queryRawUnsafe<ExistingRow[]>(
      `SELECT w.id, w.name, w.description, w.status, w.active_version_id,
              (SELECT MAX(version) FROM workflow_versions WHERE workflow_id = w.id) AS latest_version
       FROM workflows w
       WHERE w.id = $1::uuid AND w.tenant_id = $2::uuid AND w.project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    const existing = existingRows[0];
    if (!existing) throw new BadRequestException('workflow not found');

    return this.prisma.$transaction(async (tx) => {
      let activeVersionId = existing.active_version_id;
      if (dto.dsl) {
        const next = (existing.latest_version ?? 0) + 1;
        const [version] = await tx.$queryRawUnsafe<{ id: string }[]>(
          `INSERT INTO workflow_versions (workflow_id, version, dsl_json)
           VALUES ($1::uuid, $2, $3::jsonb) RETURNING id`,
          existing.id, next, JSON.stringify(dto.dsl),
        );
        if (dto.activate !== false) activeVersionId = version!.id;
      }
      await tx.$executeRawUnsafe(
        `UPDATE workflows
         SET name = COALESCE($2, name),
             description = COALESCE($3, description),
             triggers_json = COALESCE($4::jsonb, triggers_json),
             status = COALESCE($5, status),
             active_version_id = $6::uuid,
             updated_at = now()
         WHERE id = $1::uuid`,
        id,
        dto.name ?? null,
        dto.description ?? null,
        dto.triggers ? JSON.stringify(dto.triggers) : null,
        dto.status ?? null,
        activeVersionId,
      );
      const rows = await tx.$queryRawUnsafe(
        `SELECT * FROM workflows WHERE id = $1::uuid`,
        id,
      );
      return (rows as unknown[])[0];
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
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM workflows
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('workflow not found');
    await this.prisma.$executeRawUnsafe(
      `UPDATE workflows SET status = 'ARCHIVED', updated_at = now() WHERE id = $1::uuid`,
      id,
    );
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
    const rows = await this.prisma.$queryRawUnsafe<{ id: string; active_version_id: string | null }[]>(
      `SELECT id, active_version_id FROM workflows
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
         AND status = 'PUBLISHED' LIMIT 1`,
      id, tenantId, projectId,
    );
    const wf = rows[0];
    if (!wf) throw new BadRequestException('workflow not found or not published');
    const tempID = `wf-${id}-${Date.now()}`;
    const inserted = await this.prisma.$queryRawUnsafe(
      `INSERT INTO workflow_runs
         (tenant_id, project_id, workflow_id, workflow_version_id, temporal_workflow_id,
          status, trigger_source, trigger_json, input_json)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'RUNNING', $6, $7::jsonb, $7::jsonb)
       RETURNING *`,
      tenantId,
      projectId,
      id,
      wf.active_version_id,
      tempID,
      dto.triggerSource ?? 'manual',
      JSON.stringify(dto.input ?? {}),
    );
    return (inserted as unknown[])[0];
  }

  @Get(':id/runs')
  runs(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 50), 1), 200);
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM workflow_runs
       WHERE workflow_id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
       ORDER BY started_at DESC
       LIMIT $4`,
      id, tenantId, projectId, limit,
    );
  }
}

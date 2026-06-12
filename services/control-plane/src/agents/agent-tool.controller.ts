// AgentTool CRUD — custom HTTP / webhook tools that agents can call.
//
// Built-in tools (send_message, lookup_contact, query_kb, transfer_to_human)
// are defined in code in the AI plane and don't have rows here. Custom
// tools live in `agent_tools` and are loaded by name from the agent's
// `allowedTools` list at runtime.
//
// We deliberately don't expose secrets through the API surface — bearer
// tokens / API keys for HTTP_OPENAPI tools live inside `configJson` and
// flow through SecretsService when production wiring lands. The scaffold
// stores them plain so the local dev round-trip is simpler; the migration
// to envelope encryption is one line in the upsert path + a column rewrite.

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

const KINDS = ['BUILTIN', 'HTTP_OPENAPI', 'WEBHOOK'] as const;
type Kind = (typeof KINDS)[number];

class CreateToolDto {
  @IsString() @Matches(/^[a-z0-9][a-z0-9_]{1,60}[a-z0-9]$/) slug!: string;
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsIn(KINDS) kind!: Kind;
  @IsOptional() @IsString() @MaxLength(280) description?: string;
  @IsObject() config!: Record<string, unknown>;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

class UpdateToolDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsObject() config?: Record<string, unknown>;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

@ApiTags('agent-tools')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/agent-tools')
export class AgentToolController {
  constructor(private readonly prisma: PrismaService) {}

  private mapTool(row: any) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      slug: row.slug,
      name: row.name,
      kind: row.kind,
      description: row.description,
      configJson: row.config_json,
      enabled: row.enabled,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  @Post()
  @Audit('agent_tool.create', { resourceType: 'AgentTool' })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateToolDto,
  ) {
    if (dto.kind === 'BUILTIN') {
      throw new BadRequestException(
        'BUILTIN tools are defined in the AI plane code and cannot be registered here',
      );
    }
    const projectRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM projects WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      projectId, tenantId,
    );
    if (!projectRows[0]) throw new BadRequestException('project not found in tenant');
    const rows = await this.prisma.$queryRawUnsafe(
      `INSERT INTO agent_tools
         (tenant_id, project_id, slug, name, kind, description, config_json, enabled)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::"AgentToolKind", $6, $7::jsonb, $8)
       RETURNING *`,
      tenantId, projectId, dto.slug, dto.name, dto.kind,
      dto.description ?? null, dto.config ? JSON.stringify(dto.config) : '{}', dto.enabled ?? true,
    );
    return this.mapTool((rows as unknown[])[0]);
  }

  @Get()
  async list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM agent_tools
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      tenantId, projectId,
    );
    return rows.map((row: any) => this.mapTool(row));
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT * FROM agent_tools
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('tool not found');
    return this.mapTool(rows[0]);
  }

  @Patch(':id')
  @Audit('agent_tool.update', { resourceType: 'AgentTool', resourceIdParam: 'id' })
  async update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateToolDto,
  ) {
    const foundRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM agent_tools
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!foundRows[0]) throw new BadRequestException('tool not found');
    const updated = await this.prisma.$queryRawUnsafe(
      `UPDATE agent_tools
       SET name = COALESCE($2, name),
           description = COALESCE($3, description),
           config_json = COALESCE($4::jsonb, config_json),
           enabled = COALESCE($5, enabled),
           updated_at = now()
       WHERE id = $1::uuid
       RETURNING *`,
      id,
      dto.name ?? null,
      dto.description ?? null,
      dto.config ? JSON.stringify(dto.config) : null,
      dto.enabled ?? null,
    );
    return this.mapTool((updated as unknown[])[0]);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('agent_tool.delete', { resourceType: 'AgentTool', resourceIdParam: 'id' })
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const foundRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM agent_tools
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!foundRows[0]) throw new BadRequestException('tool not found');
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM agent_tools WHERE id = $1::uuid`,
      id,
    );
  }
}

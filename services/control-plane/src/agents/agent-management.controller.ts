// Agent CRUD — separate controller from agent.controller.ts (which exposes
// the runtime invoke endpoint under API-key auth) because the management
// surface is JWT-authenticated and tenant-scoped at the URL level.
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
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PrismaService } from '../common/prisma.service.js';
import { SnapshotsService } from '../resource-versioning/snapshots.service.js';

const KINDS = ['AUTORESPONDER', 'IVR_VOICE', 'COPILOT', 'WORKFLOW', 'CLASSIFIER'] as const;
type Kind = (typeof KINDS)[number];

const CHANNELS = [
  'EMAIL', 'SMS', 'WHATSAPP', 'RCS', 'VOICE', 'PUSH', 'IN_APP',
  'INSTAGRAM', 'MESSENGER', 'TELEGRAM', 'LINE', 'X_DM', 'DISCORD', 'SLACK_DM',
] as const;

class CreateAgentDto {
  @IsString() @Matches(/^[a-z0-9][a-z0-9_-]{1,60}[a-z0-9]$/) slug!: string;
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(280) description?: string;
  @IsIn(KINDS) kind!: Kind;
  @IsString() @MinLength(1) systemPrompt!: string;
  @IsString() modelRef!: string;
  @IsOptional() @IsObject() modelParams?: Record<string, unknown>;
  @IsOptional() @IsArray() @IsString({ each: true }) @ArrayMaxSize(32) allowedTools?: string[];
  @IsOptional() @IsArray() @IsString({ each: true }) channels?: string[];
  @IsOptional() @IsArray() @IsString({ each: true }) knowledgeBaseIds?: string[];
  @IsOptional() @IsObject() guardrail?: Record<string, unknown>;
}

class UpdateAgentDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() systemPrompt?: string;
  @IsOptional() @IsString() modelRef?: string;
  @IsOptional() @IsObject() modelParams?: Record<string, unknown>;
  @IsOptional() @IsArray() @IsString({ each: true }) allowedTools?: string[];
  @IsOptional() @IsArray() @IsString({ each: true }) channels?: string[];
  @IsOptional() @IsArray() @IsString({ each: true }) knowledgeBaseIds?: string[];
  @IsOptional() @IsObject() guardrail?: Record<string, unknown>;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

const GRAPH_NODE_KINDS = ['input_guard', 'llm', 'rag', 'tool', 'output_guard'] as const;
type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

class GraphNodeDto {
  @IsString() @MaxLength(80) id!: string;
  @IsIn(GRAPH_NODE_KINDS) kind!: GraphNodeKind;
  @IsOptional() @IsString() @MaxLength(120) label?: string;
  @IsOptional() @IsObject() config?: Record<string, unknown>;
}

class GraphEdgeDto {
  @IsString() @MaxLength(80) source!: string;
  @IsOptional() @IsString() @MaxLength(80) target?: string;
  @IsOptional() @IsObject() branches?: Record<string, string>;
}

class SaveAgentGraphDto {
  @IsString() @MaxLength(80) entryPoint!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(32)
  @ValidateNested({ each: true }) @Type(() => GraphNodeDto)
  nodes!: GraphNodeDto[];
  @IsArray() @ArrayMaxSize(64)
  @ValidateNested({ each: true }) @Type(() => GraphEdgeDto)
  edges!: GraphEdgeDto[];
}

@ApiTags('agents-management')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/agents')
export class AgentManagementController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly snapshots: SnapshotsService,
  ) {}

  private mapAgent(row: any) {
    if (!row) return null;
    const g = row.guardrail_json || {};
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      systemPrompt: row.system_prompt,
      modelRef: row.model,
      allowedTools: row.allowed_tools || [],
      enabled: row.enabled,
      activeVersionId: row.active_version_id,
      updatedAt: row.updated_at,
      slug: g.slug,
      kind: g.kind,
      channels: g.channels || [],
      knowledgeBaseIds: g.knowledgeBaseIds || [],
      modelParamsJson: g.modelParams || null,
      guardrail: g.guardrail || null,
      versions: row.versions || [],
    };
  }

  @Post()
  @ApiOperation({
    summary: 'Create an agent + initial AgentVersion (activated immediately).',
  })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateAgentDto,
  ) {
    const projRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM projects WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      projectId, tenantId,
    );
    if (!projRows[0]) throw new BadRequestException('project not found in tenant');

    // Extra fields (slug, kind, channels, kbIds, modelParams) don't have
    // dedicated columns on `ai_agents`; we fold them into `guardrails_json`
    // alongside the actual guardrail config so they survive round-trips.
    const guardrailsBlob = {
      slug: dto.slug,
      kind: dto.kind,
      channels: (dto.channels ?? []).filter((c) => (CHANNELS as readonly string[]).includes(c)),
      knowledgeBaseIds: dto.knowledgeBaseIds ?? [],
      modelParams: dto.modelParams ?? null,
      guardrail: dto.guardrail ?? null,
    };
    return this.prisma.$transaction(async (tx) => {
      const [agent] = await tx.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO ai_agents
           (tenant_id, project_id, name, description, model, system_prompt,
            allowed_tools, guardrail_json)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::text[], $8::jsonb)
         RETURNING id`,
        tenantId, projectId, dto.name, dto.description ?? null,
        dto.modelRef, dto.systemPrompt,
        dto.allowedTools ?? [],
        JSON.stringify(guardrailsBlob),
      );
      const [version] = await tx.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO agent_versions
           (agent_id, version, system_prompt, model, allowed_tools, guardrail_json)
         VALUES ($1::uuid, 1, $2, $3, $4::text[], $5::jsonb)
         RETURNING id`,
        agent!.id, dto.systemPrompt, dto.modelRef,
        dto.allowedTools ?? [],
        JSON.stringify(guardrailsBlob),
      );
      await tx.$executeRawUnsafe(
        `UPDATE ai_agents SET active_version_id = $2::uuid, updated_at = now() WHERE id = $1::uuid`,
        agent!.id, version!.id,
      );
      const rows = await tx.$queryRawUnsafe(
        `SELECT a.*, COALESCE(
           (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
            FROM agent_versions v WHERE v.agent_id = a.id), '[]'::jsonb
         ) AS versions
         FROM ai_agents a WHERE a.id = $1::uuid`,
        agent!.id,
      );
      return this.mapAgent((rows as unknown[])[0]);
    });
  }

  @Get()
  async list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT a.*, COALESCE(
         (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
          FROM (SELECT * FROM agent_versions WHERE agent_id = a.id
                ORDER BY version DESC LIMIT 5) v), '[]'::jsonb
       ) AS versions
       FROM ai_agents a
       WHERE a.tenant_id = $1::uuid AND a.project_id = $2::uuid AND a.deleted_at IS NULL
       ORDER BY a.updated_at DESC`,
      tenantId, projectId,
    );
    return rows.map((row: any) => this.mapAgent(row));
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT a.*, COALESCE(
         (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
          FROM agent_versions v WHERE v.agent_id = a.id), '[]'::jsonb
       ) AS versions
       FROM ai_agents a
       WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid AND a.project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('agent not found');
    return this.mapAgent(rows[0]);
  }

  @Patch(':id')
  @ApiOperation({
    summary:
      'Update an agent. Prompt + model + tool changes also create a new AgentVersion + activate it.',
  })
  async update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateAgentDto,
  ) {
    type ExistingRow = {
      id: string; name: string; description: string | null;
      model: string; system_prompt: string;
      allowed_tools: string[]; guardrail_json: unknown;
      active_version_id: string | null; enabled: boolean;
      latest_version: number | null;
    };
    const existingRows = await this.prisma.$queryRawUnsafe<ExistingRow[]>(
      `SELECT a.id, a.name, a.description, a.model, a.system_prompt,
              a.allowed_tools, a.guardrail_json, a.active_version_id, a.enabled,
              (SELECT MAX(version) FROM agent_versions WHERE agent_id = a.id) AS latest_version
       FROM ai_agents a
       WHERE a.id = $1::uuid AND a.tenant_id = $2::uuid AND a.project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    const existing = existingRows[0];
    if (!existing) throw new BadRequestException('agent not found');

    const prevGuard = (existing.guardrail_json ?? {}) as Record<string, unknown>;
    const prevTools = existing.allowed_tools ?? [];
    const versionedFieldsChanged =
      (dto.systemPrompt !== undefined && dto.systemPrompt !== existing.system_prompt) ||
      (dto.modelRef !== undefined && dto.modelRef !== existing.model) ||
      (dto.allowedTools !== undefined &&
        JSON.stringify(dto.allowedTools) !== JSON.stringify(prevTools)) ||
      dto.modelParams !== undefined ||
      dto.guardrail !== undefined;

    const nextSystemPrompt = dto.systemPrompt ?? existing.system_prompt;
    const nextModel = dto.modelRef ?? existing.model;
    const nextTools = dto.allowedTools ?? prevTools;
    const nextGuard = {
      ...prevGuard,
      ...(dto.channels !== undefined ? { channels: dto.channels } : {}),
      ...(dto.knowledgeBaseIds !== undefined ? { knowledgeBaseIds: dto.knowledgeBaseIds } : {}),
      ...(dto.modelParams !== undefined ? { modelParams: dto.modelParams } : {}),
      ...(dto.guardrail !== undefined ? { guardrail: dto.guardrail } : {}),
    };

    // Snapshot the current active state BEFORE the new version is
    // created — Friday-afternoon "I just edited the wrong agent prompt,
    // can we revert?" insurance. Only snapshots when versioned fields
    // actually changed (name/description-only edits are recoverable
    // without rollback). Best-effort: snapshot failure does not block
    // the update.
    if (versionedFieldsChanged && existing.active_version_id) {
      await this.snapshots
        .snapshot({
          tenantId,
          projectId,
          resourceType: 'AGENT',
          resourceId: existing.id,
          snapshot: {
            activeVersionId: existing.active_version_id,
            name: existing.name,
            description: existing.description,
            systemPrompt: existing.system_prompt,
            model: existing.model,
            tools: existing.allowed_tools,
            guardrails: existing.guardrail_json,
            enabled: existing.enabled,
          },
          reason: 'PRE_EDIT',
          notes: 'before agent update with versioned-field changes',
        })
        .catch(() => undefined);
    }

    return this.prisma.$transaction(async (tx) => {
      let activeVersionId = existing.active_version_id;
      if (versionedFieldsChanged) {
        const next = (existing.latest_version ?? 0) + 1;
        const [version] = await tx.$queryRawUnsafe<{ id: string }[]>(
          `INSERT INTO agent_versions
             (agent_id, version, system_prompt, model, allowed_tools, guardrail_json)
           VALUES ($1::uuid, $2, $3, $4, $5::text[], $6::jsonb)
           RETURNING id`,
          existing.id, next, nextSystemPrompt, nextModel,
          nextTools, JSON.stringify(nextGuard),
        );
        activeVersionId = version!.id;
      }
      const rows = await tx.$queryRawUnsafe(
        `UPDATE ai_agents
         SET name = COALESCE($2, name),
             description = COALESCE($3, description),
             system_prompt = $4,
             model = $5,
             allowed_tools = $6::text[],
             guardrail_json = $7::jsonb,
             enabled = COALESCE($8, enabled),
             active_version_id = $9::uuid,
             updated_at = now()
         WHERE id = $1::uuid
         RETURNING *`,
        id,
        dto.name ?? null,
        dto.description ?? null,
        nextSystemPrompt,
        nextModel,
        nextTools,
        JSON.stringify(nextGuard),
        dto.enabled ?? null,
        activeVersionId,
      );
      return this.mapAgent((rows as unknown[])[0]);
    });
  }

  @Get(':id/graph')
  @ApiOperation({
    summary:
      "Read the agent's persisted reasoning graph (LangGraph state-graph). Returns the default skeleton when the agent has not been customised.",
  })
  async getGraph(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<
      { graph_json: unknown; updated_at: Date }[]
    >(
      `SELECT graph_json, updated_at FROM ai_agents
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
         AND deleted_at IS NULL LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('agent not found');
    const persisted = rows[0].graph_json as
      | { entryPoint: string; nodes: unknown[]; edges: unknown[] }
      | null;
    if (persisted) {
      return { ...persisted, updatedAt: rows[0].updated_at.toISOString() };
    }
    // Default skeleton matches services/ai-agents/app/agents/runtime.py.
    return {
      entryPoint: 'input_guard',
      nodes: [
        { id: 'input_guard', kind: 'input_guard', label: 'Input guard' },
        { id: 'model', kind: 'llm', label: 'Model' },
        { id: 'output_guard', kind: 'output_guard', label: 'Output guard' },
      ],
      edges: [
        { source: 'input_guard', target: 'model' },
        { source: 'model', branches: { tool: 'model', final: 'output_guard' } },
        { source: 'output_guard', target: '__end__' },
      ],
      updatedAt: rows[0].updated_at.toISOString(),
    };
  }

  @Patch(':id/graph')
  @ApiOperation({
    summary:
      "Replace the agent's reasoning graph. The visual editor PATCHes the full snapshot each save — there is no partial update.",
  })
  async saveGraph(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: SaveAgentGraphDto,
  ) {
    const nodeIds = new Set(dto.nodes.map((n) => n.id));
    if (!nodeIds.has(dto.entryPoint)) {
      throw new BadRequestException('entryPoint must reference a declared node');
    }
    for (const e of dto.edges) {
      if (!nodeIds.has(e.source)) {
        throw new BadRequestException(`edge.source unknown node: ${e.source}`);
      }
      if (e.target && e.target !== '__end__' && !nodeIds.has(e.target)) {
        throw new BadRequestException(`edge.target unknown node: ${e.target}`);
      }
      for (const t of Object.values(e.branches ?? {})) {
        if (t !== '__end__' && !nodeIds.has(t)) {
          throw new BadRequestException(`edge.branches target unknown node: ${t}`);
        }
      }
    }
    const exists = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM ai_agents
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
         AND deleted_at IS NULL LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!exists[0]) throw new BadRequestException('agent not found');
    const payload = {
      entryPoint: dto.entryPoint,
      nodes: dto.nodes,
      edges: dto.edges,
    };
    const rows = await this.prisma.$queryRawUnsafe<
      { graph_json: unknown; updated_at: Date }[]
    >(
      `UPDATE ai_agents SET graph_json = $2::jsonb, updated_at = now()
       WHERE id = $1::uuid
       RETURNING graph_json, updated_at`,
      id, JSON.stringify(payload),
    );
    return { ...payload, updatedAt: rows[0]!.updated_at.toISOString() };
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM ai_agents
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('agent not found');
    await this.prisma.$executeRawUnsafe(
      `UPDATE ai_agents SET deleted_at = now(), updated_at = now() WHERE id = $1::uuid`,
      id,
    );
  }
}

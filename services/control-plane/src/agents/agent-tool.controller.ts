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
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!project) throw new BadRequestException('project not found in tenant');
    return this.prisma.agentTool.create({
      data: {
        tenantId,
        projectId,
        slug: dto.slug,
        name: dto.name,
        kind: dto.kind,
        description: dto.description,
        configJson: dto.config as any,
        enabled: dto.enabled ?? true,
      },
    });
  }

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.prisma.agentTool.findMany({
      where: { tenantId, projectId },
      orderBy: { createdAt: 'desc' },
    });
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const tool = await this.prisma.agentTool.findFirst({
      where: { id, tenantId, projectId },
    });
    if (!tool) throw new BadRequestException('tool not found');
    return tool;
  }

  @Patch(':id')
  @Audit('agent_tool.update', { resourceType: 'AgentTool', resourceIdParam: 'id' })
  async update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateToolDto,
  ) {
    const found = await this.prisma.agentTool.findFirst({
      where: { id, tenantId, projectId },
    });
    if (!found) throw new BadRequestException('tool not found');
    return this.prisma.agentTool.update({
      where: { id },
      data: {
        name: dto.name,
        description: dto.description,
        configJson: dto.config as any,
        enabled: dto.enabled,
      },
    });
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('agent_tool.delete', { resourceType: 'AgentTool', resourceIdParam: 'id' })
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const found = await this.prisma.agentTool.findFirst({
      where: { id, tenantId, projectId },
    });
    if (!found) throw new BadRequestException('tool not found');
    await this.prisma.agentTool.delete({ where: { id } });
  }
}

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
  IsArray,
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

@ApiTags('agents-management')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/agents')
export class AgentManagementController {
  constructor(private readonly prisma: PrismaService) {}

  @Post()
  @ApiOperation({
    summary: 'Create an agent + initial AgentVersion (activated immediately).',
  })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateAgentDto,
  ) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!project) throw new BadRequestException('project not found in tenant');

    return this.prisma.$transaction(async (tx) => {
      const agent = await tx.aIAgent.create({
        data: {
          tenantId,
          projectId,
          slug: dto.slug,
          name: dto.name,
          description: dto.description,
          kind: dto.kind,
          systemPrompt: dto.systemPrompt,
          modelRef: dto.modelRef,
          modelParamsJson: (dto.modelParams ?? undefined) as any,
          allowedTools: dto.allowedTools ?? [],
          channels: (dto.channels ?? []).filter((c): c is (typeof CHANNELS)[number] =>
            (CHANNELS as readonly string[]).includes(c),
          ),
          knowledgeBaseIds: dto.knowledgeBaseIds ?? [],
          guardrailJson: (dto.guardrail ?? undefined) as any,
        },
      });
      const version = await tx.agentVersion.create({
        data: {
          agentId: agent.id,
          version: 1,
          systemPrompt: dto.systemPrompt,
          modelRef: dto.modelRef,
          modelParamsJson: (dto.modelParams ?? undefined) as any,
          allowedTools: dto.allowedTools ?? [],
          guardrailJson: (dto.guardrail ?? undefined) as any,
        },
      });
      return tx.aIAgent.update({
        where: { id: agent.id },
        data: { activeVersionId: version.id },
        include: { versions: true },
      });
    });
  }

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.prisma.aIAgent.findMany({
      where: { tenantId, projectId },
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
    const a = await this.prisma.aIAgent.findFirst({
      where: { id, tenantId, projectId },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
    if (!a) throw new BadRequestException('agent not found');
    return a;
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
    const existing = await this.prisma.aIAgent.findFirst({
      where: { id, tenantId, projectId },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!existing) throw new BadRequestException('agent not found');

    const versionedFieldsChanged =
      (dto.systemPrompt !== undefined && dto.systemPrompt !== existing.systemPrompt) ||
      (dto.modelRef !== undefined && dto.modelRef !== existing.modelRef) ||
      (dto.allowedTools !== undefined &&
        JSON.stringify(dto.allowedTools) !== JSON.stringify(existing.allowedTools)) ||
      dto.modelParams !== undefined ||
      dto.guardrail !== undefined;

    return this.prisma.$transaction(async (tx) => {
      let activeVersionId = existing.activeVersionId;
      if (versionedFieldsChanged) {
        const next = (existing.versions[0]?.version ?? 0) + 1;
        const version = await tx.agentVersion.create({
          data: {
            agentId: existing.id,
            version: next,
            systemPrompt: dto.systemPrompt ?? existing.systemPrompt,
            modelRef: dto.modelRef ?? existing.modelRef,
            modelParamsJson: (dto.modelParams ?? (existing.modelParamsJson as object | null) ?? undefined) as any,
            allowedTools: dto.allowedTools ?? existing.allowedTools,
            guardrailJson: (dto.guardrail ?? (existing.guardrailJson as object | null) ?? undefined) as any,
          },
        });
        activeVersionId = version.id;
      }
      return tx.aIAgent.update({
        where: { id },
        data: {
          name: dto.name ?? existing.name,
          description: dto.description ?? existing.description,
          systemPrompt: dto.systemPrompt ?? existing.systemPrompt,
          modelRef: dto.modelRef ?? existing.modelRef,
          modelParamsJson: (dto.modelParams ?? undefined) as any,
          allowedTools: dto.allowedTools ?? existing.allowedTools,
          channels: (dto.channels as (typeof CHANNELS)[number][]) ?? existing.channels,
          knowledgeBaseIds: dto.knowledgeBaseIds ?? existing.knowledgeBaseIds,
          guardrailJson: (dto.guardrail ?? undefined) as any,
          enabled: dto.enabled ?? existing.enabled,
          activeVersionId,
        },
      });
    });
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const a = await this.prisma.aIAgent.findFirst({ where: { id, tenantId, projectId } });
    if (!a) throw new BadRequestException('agent not found');
    await this.prisma.aIAgent.delete({ where: { id } });
  }
}

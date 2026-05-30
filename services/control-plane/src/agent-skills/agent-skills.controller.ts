import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  AgentSkillsService,
  type SkillKind,
  type Visibility,
} from './agent-skills.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateSkillDto {
  @IsString() name!: string;
  @IsString() slug!: string;
  @IsString() description!: string;
  @IsIn(['OPENAPI', 'MCP', 'WEB_SEARCH', 'RAG', 'TENANT_TOOL']) kind!: SkillKind;
  @IsObject() inputSchema!: Record<string, unknown>;
  @IsOptional() @IsObject() outputSchema?: Record<string, unknown>;
  @IsOptional() @IsObject() config?: Record<string, unknown>;
  @IsOptional() @IsString() version?: string;
}

class VisibilityDto {
  @IsIn(['PRIVATE', 'TENANT', 'GLOBAL_PENDING']) visibility!: Exclude<Visibility, 'GLOBAL'>;
}

class InstallDto {
  @IsUUID() agentId!: string;
  @IsUUID() skillId!: string;
  @IsOptional() @IsObject() policy?: Record<string, unknown>;
}

class InstallEnabledDto {
  @IsBoolean() enabled!: boolean;
}

class RecordInvocationDto {
  @IsUUID() installId!: string;
  @IsBoolean() success!: boolean;
  @IsInt() @Min(0) costMillicents!: number;
  @IsOptional() @IsInt() @Min(0) latencyMs?: number;
}

@ApiTags('agent-skills')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/agent-skills')
export class AgentSkillsController {
  constructor(private readonly skills: AgentSkillsService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('includeGlobal') includeGlobal?: string,
  ) {
    return this.skills.listForTenant({
      tenantId,
      includeGlobal: includeGlobal === 'true',
    });
  }

  @Post()
  @Audit('agent_skill.create', { resourceType: 'AgentSkill' })
  @ApiOperation({
    summary:
      'Author a skill (PRIVATE by default). Use /visibility to TENANT or ' +
      'submit GLOBAL_PENDING for platform-team approval.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateSkillDto,
  ) {
    const user = req.user as { id: string };
    return this.skills.createSkill({ tenantId, ...dto, createdBy: user.id });
  }

  @Post(':id/visibility')
  @Audit('agent_skill.visibility', { resourceType: 'AgentSkill' })
  setVisibility(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: VisibilityDto,
  ) {
    return this.skills.setVisibility({ tenantId, id, visibility: dto.visibility });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.skills.getSkill({ id, tenantId });
  }

  @Get('catalog/global')
  catalog() {
    return this.skills.listGlobalCatalog();
  }

  // ---------- Installs --------------------------------------------------

  @Post('installs')
  @Audit('agent_skill.install', { resourceType: 'AgentSkillInstall' })
  install(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: InstallDto,
  ) {
    const user = req.user as { id: string };
    return this.skills.install({ tenantId, ...dto, installedBy: user.id });
  }

  @Post('installs/:installId/enabled')
  @Audit('agent_skill.install.enabled', { resourceType: 'AgentSkillInstall' })
  setEnabled(
    @Param('tenantId') tenantId: string,
    @Param('installId') installId: string,
    @Body() dto: InstallEnabledDto,
  ) {
    return this.skills.setInstallEnabled({ tenantId, installId, enabled: dto.enabled });
  }

  @Delete('installs/:installId')
  @Audit('agent_skill.uninstall', { resourceType: 'AgentSkillInstall' })
  uninstall(@Param('tenantId') tenantId: string, @Param('installId') installId: string) {
    return this.skills.uninstall({ tenantId, installId });
  }

  @Get('agents/:agentId/installs')
  forAgent(@Param('tenantId') tenantId: string, @Param('agentId') agentId: string) {
    return this.skills.installsForAgent({ tenantId, agentId });
  }

  // ---------- Usage telemetry -------------------------------------------

  @Post('invocations')
  recordInvocation(@Body() dto: RecordInvocationDto) {
    return this.skills.recordInvocation(dto);
  }

  @Get('installs/:installId/usage')
  usage(@Param('installId') installId: string, @Query('days') days?: string) {
    return this.skills.usageForInstall({
      installId,
      days: days ? Number(days) : undefined,
    });
  }
}

@ApiTags('agent-skills')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/agent-skills')
export class AgentSkillsAdminController {
  constructor(private readonly skills: AgentSkillsService) {}

  @Post(':id/approve-global')
  @Audit('agent_skill.global.approve', { resourceType: 'AgentSkill' })
  @ApiOperation({
    summary:
      'Platform-team only: flip a GLOBAL_PENDING skill to GLOBAL. Clears ' +
      'tenant_id so it becomes a true catalog entry visible to everyone.',
  })
  approveGlobal(@Param('id') id: string) {
    return this.skills.approveGlobal({ id });
  }
}

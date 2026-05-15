import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { WorkflowTemplateLibraryService, type WorkflowCategory } from './library.service.js';
import { Audit } from '../../audit/audit.interceptor.js';

class CloneDto {
  @IsOptional() @IsString() @MaxLength(120) nameOverride?: string;
}

@ApiTags('workflows')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/workflow-templates')
export class WorkflowTemplateLibraryController {
  constructor(private readonly library: WorkflowTemplateLibraryService) {}

  @Get()
  @ApiOperation({
    summary:
      'List the workflow template library — onboarding series, cart-recovery flows, OTP fallbacks, ' +
      'CSAT followups, win-back. Filter by category if you want to scope the picker.',
  })
  list(@Query('category') category?: WorkflowCategory) {
    return this.library.list(category);
  }

  @Get(':templateId')
  @ApiOperation({ summary: 'Fetch one template, including the full node + edge graph.' })
  get(@Param('templateId') templateId: string) {
    return this.library.get(templateId);
  }

  @Post(':templateId/clone')
  @Audit('workflow.clone_template', { resourceType: 'Workflow' })
  @ApiOperation({
    summary:
      'Clone a template into this project as a DRAFT workflow. The operator opens the visual ' +
      'editor next, customizes (template slugs, wait durations, segment ids), and activates.',
  })
  clone(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Body() dto: CloneDto,
  ) {
    return this.library.clone({ tenantId, projectId, templateId, nameOverride: dto.nameOverride });
  }
}

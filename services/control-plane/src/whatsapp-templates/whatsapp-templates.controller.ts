import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  Matches,
} from 'class-validator';
import {
  WhatsAppTemplatesService,
  type TemplateCategory,
  type TemplateStatus,
  type VersionStatus,
} from './whatsapp-templates.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateTemplateDto {
  @IsString() wabaId!: string;
  @Matches(/^[a-z0-9_]{1,512}$/) name!: string;
  @IsString() @MaxLength(20) language!: string;
  @IsIn(['AUTHENTICATION', 'MARKETING', 'UTILITY']) category!: TemplateCategory;
  @IsArray() components!: unknown[];
}

class NewVersionDto {
  @IsArray() components!: unknown[];
}

class SetStatusDto {
  @IsIn([
    'DRAFT', 'SUBMITTED', 'PENDING', 'IN_APPEAL',
    'APPROVED', 'REJECTED', 'DISABLED', 'PAUSED',
  ]) status!: TemplateStatus;
  @IsOptional() @IsString() metaTemplateId?: string;
  @IsOptional() @IsString() qualityRating?: string;
  @IsOptional() @IsString() rejectionReason?: string;
  @IsOptional() @IsString() pausedReason?: string;
}

class SetVersionStatusDto {
  @IsIn(['PENDING', 'APPROVED', 'REJECTED', 'ARCHIVED']) status!: VersionStatus;
  @IsOptional() @IsString() rejectionReason?: string;
}

@ApiTags('whatsapp-templates')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/whatsapp-templates')
export class WhatsAppTemplatesController {
  constructor(private readonly templates: WhatsAppTemplatesService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('wabaId') wabaId?: string,
  ) {
    return this.templates.list(tenantId, projectId, wabaId);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.templates.get(tenantId, id);
  }

  @Post()
  @Audit('whatsapp_template.create', { resourceType: 'WhatsAppTemplate' })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateTemplateDto,
  ) {
    return this.templates.create(tenantId, projectId, dto);
  }

  @Post(':id/submit')
  @Audit('whatsapp_template.submit', { resourceType: 'WhatsAppTemplate' })
  @ApiOperation({ summary: 'Submit a DRAFT/REJECTED template to Meta for review.' })
  submit(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.templates.submit(tenantId, id);
  }

  @Post(':id/versions')
  @Audit('whatsapp_template.new_version', { resourceType: 'WhatsAppTemplate' })
  @ApiOperation({
    summary:
      'Submit a new content version against an approved template. Previous ' +
      'version keeps sending until the new one is approved.',
  })
  newVersion(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: NewVersionDto,
  ) {
    return this.templates.submitNewVersion(tenantId, id, dto.components);
  }

  @Get(':id/versions')
  listVersions(@Param('id') id: string) {
    return this.templates.listVersions(id);
  }

  @Post(':id/status')
  @HttpCode(204)
  @Audit('whatsapp_template.set_status', { resourceType: 'WhatsAppTemplate' })
  @ApiOperation({
    summary: 'Operator-only: apply Meta status update (webhook receiver lands here).',
  })
  async setStatus(@Param('id') id: string, @Body() dto: SetStatusDto) {
    await this.templates.setStatus(id, dto.status, dto);
  }

  @Post('versions/:versionId/status')
  @HttpCode(204)
  @Audit('whatsapp_template_version.set_status', { resourceType: 'WhatsAppTemplateVersion' })
  async setVersionStatus(
    @Param('versionId') versionId: string,
    @Body() dto: SetVersionStatusDto,
  ) {
    await this.templates.setVersionStatus(versionId, dto.status, dto);
  }

  @Post('poll-once')
  @HttpCode(200)
  @ApiOperation({ summary: 'Manually trigger the Meta poll worker (runs every 5min in prod).' })
  pollOnce() {
    return this.templates.pollOnce();
  }
}

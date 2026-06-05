import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Headers,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { ProjectService } from './project.service.js';
import { MessageService } from '../messaging/message.service.js';
import { SendMessageDto, BatchSendDto } from '../messaging/message.controller.js';

class CreateProjectDto {
  @IsString() @MinLength(2) @MaxLength(60) name!: string;
  @IsString() @Matches(/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/) slug!: string;
  @IsOptional() @IsIn(['DEVELOPMENT', 'STAGING', 'PRODUCTION']) env?: 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';
}

class UpdateProjectDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(60) name?: string;
  @IsOptional() @IsString() @MaxLength(280) description?: string;
}

class UpdateProjectSettingsDto {
  @IsOptional() @IsInt() @Min(1) @Max(3650) messageRetentionDays?: number;
  @IsOptional() @IsInt() @Min(1) @Max(3650) piiRetentionDays?: number;
  @IsOptional() @IsInt() @Min(0) dailySendCap?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1) bounceRateThreshold?: number;
  @IsOptional() @IsString() @Matches(/^\d{2}:\d{2}(:\d{2})?$/) quietHoursStart?: string;
  @IsOptional() @IsString() @Matches(/^\d{2}:\d{2}(:\d{2})?$/) quietHoursEnd?: string;
  @IsOptional() @IsString() @MaxLength(2000) unsubscribeFooter?: string;
}

@ApiTags('projects')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects')
export class ProjectController {
  constructor(
    private readonly projects: ProjectService,
    private readonly messages: MessageService,
  ) {}

  @Post(':id/messages')
  async sendMessage(
    @Param('tenantId') tenantId: string,
    @Param('id') projectId: string,
    @Body() dto: SendMessageDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // Validate that the project belongs to the tenant.
    await this.projects.get(tenantId, projectId);
    return this.messages.enqueue({
      tenantId,
      projectId,
      channel: dto.channel,
      to: dto.to,
      from: dto.from,
      templateId: dto.templateId,
      templateVariables: dto.templateVariables,
      body: dto.body,
      scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : undefined,
      idempotencyKey,
      contactId: dto.contactId,
      metadata: dto.metadata,
    });
  }

  @Post(':id/messages/batch')
  async sendMessagesBatch(
    @Param('tenantId') tenantId: string,
    @Param('id') projectId: string,
    @Body() dto: BatchSendDto,
  ) {
    await this.projects.get(tenantId, projectId);
    const results: Array<{ ok: boolean; id?: string; error?: string }> = [];
    for (const m of dto.messages) {
      try {
        const created = await this.messages.enqueue({
          tenantId,
          projectId,
          channel: m.channel,
          to: m.to,
          from: m.from,
          templateId: m.templateId,
          templateVariables: m.templateVariables,
          body: m.body,
          scheduledFor: m.scheduledFor ? new Date(m.scheduledFor) : undefined,
          contactId: m.contactId,
          metadata: m.metadata,
        });
        results.push({ ok: true, id: created.id });
      } catch (e) {
        results.push({ ok: false, error: (e as Error).message });
      }
    }
    return { count: results.length, results };
  }

  @Post()
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateProjectDto) {
    return this.projects.create(tenantId, dto);
  }

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.projects.list(tenantId);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.projects.get(tenantId, id);
  }

  @Patch(':id')
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateProjectDto,
  ) {
    return this.projects.update(tenantId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async archive(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.projects.softDelete(tenantId, id);
  }

  @Get(':id/settings')
  async getSettings(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    // Validate the project belongs to the tenant before exposing settings.
    await this.projects.get(tenantId, id);
    const [row] = await this.projects.getSettings(id);
    return row ?? null;
  }

  @Put(':id/settings')
  async updateSettings(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateProjectSettingsDto,
  ) {
    await this.projects.get(tenantId, id);
    return this.projects.upsertSettings(id, dto);
  }
}

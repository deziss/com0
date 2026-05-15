import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import { CampaignsService, type CampaignStatus } from './campaigns.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateCampaignDto {
  @IsString() projectId!: string;
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsString() channel!: string;
  @IsOptional() @IsArray() cascadeChannels?: string[];
  @IsOptional() @IsUUID() segmentId?: string;
  @IsOptional() @IsObject() audienceFilter?: Record<string, unknown>;
  @IsOptional() @IsUUID() templateId?: string;
  @IsOptional() @IsUUID() experimentId?: string;
  @IsOptional() @IsString() scheduledAt?: string;
  @IsOptional() @IsInt() @Min(0) budgetCents?: number;
  @IsOptional() @IsInt() @Min(1) ratePerMinute?: number;
  @IsOptional() @IsString() timezone?: string;
}

class UpdateCampaignDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsArray() cascadeChannels?: string[];
  @IsOptional() @IsUUID() segmentId?: string;
  @IsOptional() @IsObject() audienceFilter?: Record<string, unknown>;
  @IsOptional() @IsUUID() templateId?: string;
  @IsOptional() @IsUUID() experimentId?: string;
  @IsOptional() @IsString() scheduledAt?: string;
  @IsOptional() @IsInt() @Min(0) budgetCents?: number;
  @IsOptional() @IsInt() @Min(1) ratePerMinute?: number;
  @IsOptional() @IsString() timezone?: string;
}

@ApiTags('campaigns')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/campaigns')
export class CampaignsController {
  constructor(private readonly svc: CampaignsService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId: string,
    @Query('status') status?: CampaignStatus,
  ) {
    return this.svc.listCampaigns(tenantId, projectId, status);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.getCampaign(tenantId, id);
  }

  @Post()
  @Audit('campaign.create', { resourceType: 'Campaign' })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateCampaignDto) {
    return this.svc.createCampaign({ tenantId, ...dto });
  }

  @Put(':id')
  @Audit('campaign.update', { resourceType: 'Campaign' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateCampaignDto,
  ) {
    return this.svc.updateCampaign(id, tenantId, dto);
  }

  @Post(':id/schedule')
  @HttpCode(200)
  @Audit('campaign.schedule', { resourceType: 'Campaign' })
  schedule(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.transition(tenantId, id, 'SCHEDULED');
  }

  @Post(':id/start')
  @HttpCode(200)
  @Audit('campaign.start', { resourceType: 'Campaign' })
  start(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.transition(tenantId, id, 'RUNNING');
  }

  @Post(':id/pause')
  @HttpCode(200)
  @Audit('campaign.pause', { resourceType: 'Campaign' })
  pause(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.transition(tenantId, id, 'PAUSED');
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @Audit('campaign.cancel', { resourceType: 'Campaign' })
  cancel(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.transition(tenantId, id, 'CANCELLED');
  }

  @Get(':id/messages')
  listMessages(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listCampaignMessages(id, tenantId, status, limit ? parseInt(limit, 10) : 100);
  }
}

// ---------- Internal: expansion worker + stats ---------------------------

@ApiTags('campaigns')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/campaigns')
export class CampaignsInternalController {
  constructor(private readonly svc: CampaignsService) {}

  @Post(':id/queue-messages')
  @HttpCode(200)
  @ApiOperation({ summary: 'Campaign expansion worker: bulk-insert campaign_messages rows.' })
  queueMessages(
    @Param('id') id: string,
    @Body() body: { messages: Array<{ contactId: string; channel: string }> },
  ) {
    return this.svc.bulkQueueMessages(id, body.messages);
  }

  @Post(':id/message-status')
  @HttpCode(204)
  async updateMessageStatus(
    @Param('id') campaignId: string,
    @Body() body: { contactId: string; status: string; messageId?: string },
  ) {
    await this.svc.updateMessageStatus(campaignId, body.contactId, body.status, body.messageId);
  }

  @Post(':id/stats')
  @HttpCode(204)
  async incrementStats(
    @Param('id') campaignId: string,
    @Body() body: { field: 'opens' | 'clicks' | 'unsubscribes' | 'conversions'; delta?: number },
  ) {
    await this.svc.incrementStats(campaignId, body.field, body.delta);
  }

  @Post(':id/complete')
  @HttpCode(200)
  complete(@Param('id') id: string, @Query('tenantId') tenantId: string) {
    return this.svc.transition(tenantId, id, 'COMPLETED');
  }
}

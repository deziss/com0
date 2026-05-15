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
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { ShortLinksService, type LinkStatus } from './short-links.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateLinkDto {
  @IsString() projectId!: string;
  @IsUrl() destinationUrl!: string;
  @IsOptional() @IsString() domain?: string;
  @IsOptional() @IsString() slug?: string;
  @IsOptional() @IsString() utmSource?: string;
  @IsOptional() @IsString() utmMedium?: string;
  @IsOptional() @IsString() utmCampaign?: string;
  @IsOptional() @IsString() utmContent?: string;
  @IsOptional() @IsUUID() messageId?: string;
  @IsOptional() @IsUUID() campaignId?: string;
  @IsOptional() @IsUUID() contactId?: string;
  @IsOptional() @IsString() expiresAt?: string;
}

class RecordClickDto {
  @IsOptional() @IsUUID() contactId?: string;
  @IsOptional() @IsString() countryCode?: string;
  @IsOptional() @IsString() regionCode?: string;
  @IsOptional() @IsString() ipPrefix?: string;
  @IsOptional() @IsIn(['WEB','MOBILE_APP','EMAIL_CLIENT','UNKNOWN']) clientType?: string;
}

@ApiTags('short-links')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/short-links')
export class ShortLinksController {
  constructor(private readonly svc: ShortLinksService) {}

  @Get()
  list(
    @Query('projectId') projectId: string,
    @Query('status') status?: LinkStatus,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listLinks(projectId, status, limit ? parseInt(limit, 10) : 50);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.getLink(id, tenantId);
  }

  @Post()
  @Audit('short_link.create', { resourceType: 'ShortLink' })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateLinkDto) {
    return this.svc.createLink({ tenantId, ...dto });
  }

  @Post(':id/disable')
  @HttpCode(200)
  @Audit('short_link.disable', { resourceType: 'ShortLink' })
  disable(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.disable(id, tenantId);
  }

  @Get(':id/stats')
  @ApiOperation({ summary: 'Daily click counts for the link (last N days).' })
  stats(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('days') days?: string,
  ) {
    return this.svc.clickStats(id, tenantId, days ? parseInt(days, 10) : 30);
  }
}

// ---------- Internal: edge-callable redirect + click tracking ------------

@ApiTags('short-links')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/short-links')
export class ShortLinksInternalController {
  constructor(private readonly svc: ShortLinksService) {}

  @Post('resolve')
  @HttpCode(200)
  @ApiOperation({ summary: 'Edge redirect worker: resolve domain+slug, record click, return destination URL.' })
  resolve(
    @Query('domain') domain: string,
    @Query('slug') slug: string,
    @Body() dto: RecordClickDto,
  ) {
    return this.svc.trackAndRedirect(domain, slug, dto);
  }

  @Post('sweep-expired')
  @HttpCode(200)
  sweepExpired() {
    return this.svc.sweepExpired();
  }
}

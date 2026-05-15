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
import { IsBoolean, IsIn, IsOptional, IsString, MinLength } from 'class-validator';
import type { Request } from 'express';
import { SiemService, type SiemFormat, type SiemTransport } from './siem.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateForwarderDto {
  @IsString() name!: string;
  @IsIn(['CEF', 'LEEF', 'JSON']) format!: SiemFormat;
  @IsIn(['HTTPS', 'SYSLOG_TLS']) transport!: SiemTransport;
  @IsString() endpoint!: string;
  @IsString() @MinLength(24) secret!: string;
  @IsOptional() @IsString() actionPrefix?: string;
  @IsOptional() @IsString() resourceType?: string;
}

class ToggleForwarderDto {
  @IsBoolean() enabled!: boolean;
}

@ApiTags('siem')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/siem')
export class SiemController {
  constructor(private readonly siem: SiemService) {}

  @Get('forwarders')
  @ApiOperation({
    summary:
      'List configured SIEM forwarders. Each row tracks its own audit-log ' +
      'cursor; restart-safe even if the worker dies mid-batch.',
  })
  list(@Param('tenantId') tenantId: string) {
    return this.siem.list(tenantId);
  }

  @Post('forwarders')
  @Audit('siem.forwarder.create', { resourceType: 'SiemForwarder' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateForwarderDto,
  ) {
    const user = req.user as { id: string };
    return this.siem.create({ ...dto, tenantId, createdBy: user.id });
  }

  @Post('forwarders/:id/toggle')
  @Audit('siem.forwarder.toggle', { resourceType: 'SiemForwarder' })
  toggle(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ToggleForwarderDto,
  ) {
    return this.siem.setEnabled({ tenantId, id, enabled: dto.enabled });
  }

  @Delete('forwarders/:id')
  @Audit('siem.forwarder.delete', { resourceType: 'SiemForwarder' })
  delete(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.siem.delete({ tenantId, id });
  }

  @Get('export')
  @ApiOperation({
    summary:
      'On-demand pull export of audit events in CEF/LEEF/JSON. Capped at ' +
      '31 days per call — for larger spans use the /audit/export CSV endpoint.',
  })
  exportRange(
    @Param('tenantId') tenantId: string,
    @Query('format') format: SiemFormat,
    @Query('since') since: string,
    @Query('until') until?: string,
  ) {
    return this.siem.exportRange({ tenantId, format, since, until });
  }
}

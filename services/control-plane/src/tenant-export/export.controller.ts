import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import type { Request } from 'express';
import { TenantExportService, type ExportScope } from './export.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsOptional() @IsIn(['FULL', 'PII_ONLY', 'BILLING_ONLY', 'AUDIT_ONLY']) scope?: ExportScope;
  @IsOptional() @IsUUID() projectScope?: string;
}

@ApiTags('tenant-export')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/exports')
export class TenantExportController {
  constructor(private readonly exports: TenantExportService) {}

  @Get()
  @ApiOperation({ summary: 'List recent tenant exports — most recent first.' })
  list(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.exports.list(tenantId, limit ? Number(limit) : undefined);
  }

  @Post()
  @Audit('tenant.export', { resourceType: 'Tenant' })
  @ApiOperation({
    summary:
      'Queue a new export. The worker dumps each table to NDJSON inside a tarball, uploads to ' +
      'S3, and the row\'s `downloadUrl` becomes available once status flips to COMPLETED.',
  })
  enqueue(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateDto,
  ) {
    const user = req.user as { id: string };
    return this.exports.enqueue({
      tenantId,
      requestedBy: user.id,
      scope: dto.scope,
      projectScope: dto.projectScope,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Fetch one export. The downloadUrl is signed with a 15-minute TTL.' })
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.exports.get(tenantId, id);
  }
}

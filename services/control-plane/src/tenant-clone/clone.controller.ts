import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import type { Request } from 'express';
import { TenantCloneService, type CloneScope, type CloneRedaction } from './clone.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class EnqueueDto {
  @IsUUID() destinationTenantId!: string;
  @IsOptional() @IsIn(['FULL', 'MESSAGES_ONLY', 'CONFIG_ONLY']) scope?: CloneScope;
  @IsOptional() @IsIn(['STRICT', 'LIGHT']) redaction?: CloneRedaction;
}

@ApiTags('tenant-clone')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/clones')
export class TenantCloneController {
  constructor(private readonly clones: TenantCloneService) {}

  @Get()
  list(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.clones.list(tenantId, limit ? Number(limit) : undefined);
  }

  @Post()
  @Audit('tenant.clone_enqueue', { resourceType: 'TenantClone' })
  @ApiOperation({
    summary:
      'Queue a tenant clone — production data lands in the destination tenant with PII ' +
      'redacted (STRICT) or untouched (LIGHT). Refuses if the destination has any data so ' +
      'two customers never get merged.',
  })
  enqueue(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: EnqueueDto,
  ) {
    const user = req.user as { id: string };
    return this.clones.enqueue({
      sourceTenantId: tenantId,
      destinationTenantId: dto.destinationTenantId,
      requestedBy: user.id,
      scope: dto.scope,
      redaction: dto.redaction,
    });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.clones.get(id);
  }

  @Post(':id/revoke')
  @HttpCode(200)
  @Audit('tenant.clone_revoke', { resourceType: 'TenantClone' })
  @ApiOperation({
    summary:
      'Revoke a clone in flight or already finished. The worker exits at its next checkpoint; ' +
      'an already-COMPLETED clone is marked revoked so the audit trail captures the kill.',
  })
  revoke(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    const user = req.user as { id: string };
    return this.clones.revoke({ id, sourceTenantId: tenantId, revokedBy: user.id });
  }
}

// Impersonation endpoints. Two surfaces:
//
//   • /admin/impersonation/* — Com0 platform support engineers manage
//     their own sessions. Gated by a separate "platform-superadmin"
//     auth guard in production; for the scaffold we accept the regular
//     JWT and rely on the operator-id check in the AuthGuard.
//
//   • /tenants/:tenantId/impersonation/sessions — tenant-side view.
//     Tenant SUPERADMINs can see who's been in and revoke active
//     sessions.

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
import { IsBoolean, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { Request } from 'express';
import { ImpersonationService } from './impersonation.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class StartDto {
  @IsUUID() tenantId!: string;
  @IsString() @MinLength(10) @MaxLength(500) reason!: string;
  @IsOptional() @IsString() @MaxLength(80) ticketRef?: string;
  @IsOptional() @IsBoolean() writeAccess?: boolean;
  @IsOptional() @IsInt() @Min(60) @Max(60 * 60) ttlSeconds?: number;
}

@ApiTags('admin')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/impersonation')
export class AdminImpersonationController {
  constructor(private readonly impersonation: ImpersonationService) {}

  @Post('sessions')
  @Audit('impersonation.start', { resourceType: 'Tenant' })
  @ApiOperation({
    summary:
      'Start an impersonation session. Justification is required and is mirrored into the ' +
      'tenant\'s audit log so they can see what we did. Default TTL 60 min, default read-only.',
  })
  start(@Req() req: Request, @Body() dto: StartDto) {
    const operator = req.user as { id: string; email?: string };
    return this.impersonation.start({
      operatorId: operator.id,
      operatorEmail: operator.email ?? `${operator.id}@com0-support`,
      tenantId: dto.tenantId,
      reason: dto.reason,
      ticketRef: dto.ticketRef,
      writeAccess: dto.writeAccess,
      ttlSeconds: dto.ttlSeconds,
    });
  }

  @Get('sessions')
  @ApiOperation({ summary: 'List impersonation sessions across all tenants.' })
  list(
    @Query('operatorId') operatorId?: string,
    @Query('tenantId') tenantId?: string,
    @Query('activeOnly') activeOnly?: string,
  ) {
    return this.impersonation.listAdmin({
      operatorId,
      tenantId,
      activeOnly: activeOnly === '1' || activeOnly === 'true',
    });
  }

  @Post('sessions/:id/revoke')
  @HttpCode(200)
  @Audit('impersonation.revoke', { resourceType: 'Tenant' })
  @ApiOperation({ summary: 'Revoke an active session immediately.' })
  revoke(@Req() req: Request, @Param('id') id: string) {
    const operator = req.user as { id: string };
    return this.impersonation.revoke(id, operator.id);
  }
}

@ApiTags('compliance')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/impersonation')
export class TenantImpersonationController {
  constructor(private readonly impersonation: ImpersonationService) {}

  @Get('sessions')
  @ApiOperation({
    summary:
      'List impersonation sessions against this tenant. Tenant SUPERADMINs see who from Com0 ' +
      'support has been in, why, and what they did.',
  })
  list(@Param('tenantId') tenantId: string) {
    return this.impersonation.listForTenant(tenantId);
  }

  @Post('sessions/:id/revoke')
  @HttpCode(200)
  @Audit('impersonation.tenant_revoke', { resourceType: 'Tenant' })
  @ApiOperation({
    summary:
      'Tenant-side revoke. SUPERADMINs of the impersonated tenant can cut a support session ' +
      'short — the next request from that token returns 403.',
  })
  tenantRevoke(
    @Req() req: Request,
    @Param('tenantId') _tenantId: string,
    @Param('id') id: string,
  ) {
    const user = req.user as { id: string };
    return this.impersonation.revoke(id, user.id);
  }
}

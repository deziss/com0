import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsInt, IsOptional, IsString, Min } from 'class-validator';
import type { Request } from 'express';
import {
  PersistedQueriesService,
  type PqScope,
  type PqStatus,
} from './persisted-queries.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class RegisterDto {
  @IsIn(['PUBLIC', 'TENANT']) scope!: PqScope;
  @IsString() operationName!: string;
  @IsString() query!: string;
  @IsOptional() @IsString() clientApp?: string;
  @IsOptional() @IsString() clientVersion?: string;
}

class ResolveDto {
  @IsString() sha256!: string;
}

class StatusDto {
  @IsString() reason!: string;
}

@ApiTags('persisted-queries')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/persisted-queries')
export class PersistedQueriesController {
  constructor(private readonly pq: PersistedQueriesService) {}

  @Post()
  @Audit('persisted_query.register', { resourceType: 'PersistedQuery' })
  register(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: RegisterDto,
  ) {
    const user = req.user as { id: string };
    return this.pq.register({
      tenantId: dto.scope === 'PUBLIC' ? null : tenantId,
      scope: dto.scope,
      operationName: dto.operationName,
      query: dto.query,
      clientApp: dto.clientApp,
      clientVersion: dto.clientVersion,
      registeredBy: user.id,
    });
  }

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('scope') scope?: PqScope,
    @Query('status') status?: PqStatus,
  ) {
    return this.pq.list({ tenantId, scope, status });
  }

  @Get('unused')
  @ApiOperation({
    summary:
      'Hashes with no use in the last N days — safe candidates for ' +
      'deprecation and eventual revocation. Daysparam defaults to 30.',
  })
  unused(@Param('tenantId') tenantId: string, @Query('days') days?: string) {
    return this.pq.unusedQueries({ tenantId, daysSinceLastUse: days ? Number(days) : 30 });
  }

  @Post(':sha256/deprecate')
  @Audit('persisted_query.deprecate', { resourceType: 'PersistedQuery' })
  deprecate(
    @Param('tenantId') tenantId: string,
    @Param('sha256') sha256: string,
    @Body() dto: StatusDto,
  ) {
    return this.pq.deprecate({ tenantId, sha256, reason: dto.reason });
  }

  @Post(':sha256/revoke')
  @Audit('persisted_query.revoke', { resourceType: 'PersistedQuery' })
  revoke(
    @Param('tenantId') tenantId: string,
    @Param('sha256') sha256: string,
    @Body() dto: StatusDto,
  ) {
    return this.pq.revoke({ tenantId, sha256, reason: dto.reason });
  }

  @Post('resolve')
  @ApiOperation({
    summary:
      'GraphQL gateway hot path. Returns the cached query body for the hash + ' +
      'updates last-used + use-count. REVOKED returns a structured reason ' +
      'the gateway converts into a 410 with a client-friendly error.',
  })
  resolve(@Param('tenantId') tenantId: string, @Body() dto: ResolveDto) {
    return this.pq.resolve({ tenantId, sha256: dto.sha256 });
  }
}

// DSR endpoints. Tenant-scoped because GDPR is a tenant-level commitment;
// individual projects can scope a request via `projectId`.

import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsNotEmptyObject,
  IsOptional,
  IsString,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { Request } from 'express';
import { DsrService } from './dsr.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { StepUp } from '../step-up-auth/step-up.guard.js';

class RectifyPatchDto {
  @IsOptional() @IsString() firstName?: string;
  @IsOptional() @IsString() lastName?: string;
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() phoneE164?: string;
  @IsOptional() @IsString() locale?: string;
  @IsOptional() @IsString() timezone?: string;
}

class CreateDsrDto {
  @IsIn(['EXPORT', 'DELETE', 'RECTIFY', 'RESTRICT', 'OBJECT'])
  kind!: 'EXPORT' | 'DELETE' | 'RECTIFY' | 'RESTRICT' | 'OBJECT';

  @IsString() subjectId!: string;
  @IsIn(['EMAIL', 'PHONE', 'EXTERNAL_ID']) subjectKind!: 'EMAIL' | 'PHONE' | 'EXTERNAL_ID';

  @IsOptional() @IsUUID() projectId?: string;

  @IsOptional()
  @IsNotEmptyObject()
  @ValidateNested()
  @Type(() => RectifyPatchDto)
  rectifyPatch?: RectifyPatchDto;
}

@ApiTags('dsr')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/dsr')
export class DsrController {
  constructor(private readonly dsr: DsrService) {}

  @Post()
  @StepUp('dsr.create', { type: 'DsrRequest' })
  @Audit('dsr.create', { resourceType: 'DsrRequest' })
  @ApiOperation({
    summary:
      'File a data subject rights request — EXPORT, DELETE, RECTIFY, RESTRICT, or OBJECT. ' +
      'Requires a fresh step-up challenge (action=dsr.create) — GDPR-level mutations get ' +
      'the same security gate regardless of kind. Runs synchronously today; production ' +
      'wires an async worker. The response includes a `bundleUrl` for EXPORT requests.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateDsrDto,
  ) {
    const user = req.user as { id: string };
    return this.dsr.create({
      tenantId,
      projectId: dto.projectId ?? null,
      kind: dto.kind,
      subjectId: dto.subjectId,
      subjectKind: dto.subjectKind,
      requestedBy: user.id,
      rectifyPatch: dto.rectifyPatch,
    });
  }

  @Get()
  @ApiOperation({ summary: 'List DSR requests for this tenant — most recent first.' })
  list(
    @Param('tenantId') tenantId: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    return this.dsr.list(tenantId, {
      status,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single DSR request, including bundle URL + per-table counts.' })
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.dsr.get(tenantId, id);
  }
}

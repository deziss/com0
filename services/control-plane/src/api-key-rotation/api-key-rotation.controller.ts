import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import type { Request } from 'express';
import { ApiKeyRotationService } from './api-key-rotation.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { StepUp } from '../step-up-auth/step-up.guard.js';

class InitiateDto {
  @IsOptional() @IsInt() @Min(1) @Max(30) overlapDays?: number;
}

class CancelDto {
  @IsString() reason!: string;
}

@ApiTags('api-key-rotation')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/api-keys/:keyId/rotations')
export class ApiKeyRotationController {
  constructor(private readonly rotation: ApiKeyRotationService) {}

  @Post()
  @StepUp('api_key.rotate', { resourceFrom: 'params.keyId', type: 'ApiKey' })
  @Audit('api_key.rotation.initiate', { resourceType: 'ApiKey' })
  @ApiOperation({
    summary:
      'Start a dual-validity rotation: provisions a new key, returns its ' +
      'secret ONCE, lets both keys validate for an overlap window (default ' +
      '7 days), then expires the old key automatically. Requires a fresh ' +
      'step-up challenge — see /step-up/challenges with action=api_key.rotate.',
  })
  initiate(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('keyId') keyId: string,
    @Body() dto: InitiateDto,
  ) {
    const user = req.user as { id: string };
    return this.rotation.initiate({
      tenantId,
      keyId,
      overlapDays: dto.overlapDays,
      initiatedBy: user.id,
    });
  }
}

@ApiTags('api-key-rotation')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/api-key-rotations')
export class ApiKeyRotationAdminController {
  constructor(private readonly rotation: ApiKeyRotationService) {}

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.rotation.list({ tenantId });
  }

  @Post(':id/cancel')
  @Audit('api_key.rotation.cancel', { resourceType: 'ApiKey' })
  @ApiOperation({
    summary:
      'Back out of an in-flight rotation. Revokes the new (unused) key ' +
      'and leaves the old one active. Used when a deploy goes sideways.',
  })
  cancel(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: CancelDto,
  ) {
    return this.rotation.cancel({ tenantId, rotationId: id, reason: dto.reason });
  }
}

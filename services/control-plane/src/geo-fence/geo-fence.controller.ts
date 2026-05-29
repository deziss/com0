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
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import type { Request } from 'express';
import {
  GeoFenceService,
  type Decision,
  type FenceCategory,
  type FenceKind,
  type FenceScope,
} from './geo-fence.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateFenceDto {
  @IsString() name!: string;
  @IsIn(['BLOCK', 'ALLOWLIST_ONLY']) ruleKind!: FenceKind;
  @IsOptional() @IsArray() channels?: string[];
  @IsOptional() @IsArray() countries?: string[];
  @IsOptional() @IsArray() regions?: string[];
  @IsOptional() @IsArray() senderCountries?: string[];
  @IsString() reason!: string;
  @IsIn(['SANCTIONS', 'CARRIER_POLICY', 'TENANT_POLICY', 'DPA', 'OTHER']) category!: FenceCategory;
}

class ToggleDto {
  @IsBoolean() enabled!: boolean;
}

class OverrideDto {
  @IsOptional() @IsString() overrideUntil?: string | null;
}

class EvaluateDto {
  @IsString() channel!: string;
  @IsOptional() @IsString() senderCountry?: string;
  @IsString() recipientCountry!: string;
  @IsOptional() @IsString() recipientRegion?: string;
  @IsOptional() @IsUUID() messageId?: string;
}

@ApiTags('geo-fence')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/geo-fences')
export class GeoFenceController {
  constructor(private readonly geo: GeoFenceService) {}

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.geo.list(tenantId);
  }

  @Post()
  @Audit('geo_fence.create', { resourceType: 'GeoFence' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateFenceDto,
  ) {
    const user = req.user as { id: string };
    return this.geo.createFence({
      ...dto,
      scope: 'TENANT' as FenceScope,
      tenantId,
      createdBy: user.id,
    });
  }

  @Post(':id/toggle')
  @Audit('geo_fence.toggle', { resourceType: 'GeoFence' })
  toggle(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ToggleDto,
  ) {
    return this.geo.setEnabled({ tenantId, fenceId: id, enabled: dto.enabled });
  }

  @Post(':id/override')
  @Audit('geo_fence.override', { resourceType: 'GeoFence' })
  @ApiOperation({
    summary:
      'Sales-engineering exception window: temporarily suspend this fence ' +
      'until the supplied timestamp. NULL clears the override and re-enables.',
  })
  override(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: OverrideDto,
  ) {
    return this.geo.setOverride({
      tenantId,
      fenceId: id,
      overrideUntil: dto.overrideUntil ?? null,
    });
  }

  @Post('evaluate')
  @ApiOperation({
    summary:
      'Send pipeline hot path: returns ALLOW / BLOCK / ALLOWLIST_REJECT for ' +
      'the given (sender, recipient, channel). GLOBAL sanctions fences always ' +
      'evaluate first and can\'t be overridden by tenant rules.',
  })
  evaluate(@Param('tenantId') tenantId: string, @Body() dto: EvaluateDto) {
    return this.geo.evaluate({ tenantId, ...dto });
  }

  @Get('decisions')
  decisions(
    @Param('tenantId') tenantId: string,
    @Query('decision') decisionFilter?: Decision,
    @Query('limit') limit?: string,
  ) {
    return this.geo.recentDecisions({
      tenantId,
      decisionFilter,
      limit: limit ? Number(limit) : undefined,
    });
  }
}

// Internal admin surface — GLOBAL fences live here (sanctions, carrier
// policy). Operators (com0 staff) own these; tenants can't see them.
@ApiTags('geo-fence')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/geo-fences')
export class GeoFenceAdminController {
  constructor(private readonly geo: GeoFenceService) {}

  @Get()
  listGlobal() {
    return this.geo.list(null);
  }

  @Post()
  @Audit('geo_fence.global.create', { resourceType: 'GeoFence' })
  createGlobal(@Req() req: Request, @Body() dto: CreateFenceDto) {
    const user = req.user as { id: string };
    return this.geo.createFence({
      ...dto,
      scope: 'GLOBAL' as FenceScope,
      tenantId: null,
      createdBy: user.id,
    });
  }

  @Post(':id/toggle')
  @Audit('geo_fence.global.toggle', { resourceType: 'GeoFence' })
  toggleGlobal(@Param('id') id: string, @Body() dto: ToggleDto) {
    return this.geo.setEnabled({ tenantId: null, fenceId: id, enabled: dto.enabled });
  }
}

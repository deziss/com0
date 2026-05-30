import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  FeatureFlagsService,
  type FlagKind,
  type FlagState,
} from './feature-flags.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateFlagDto {
  @IsString() key!: string;
  @IsString() description!: string;
  @IsOptional() @IsIn(['BOOLEAN', 'STRING', 'JSON']) flagKind?: FlagKind;
  @IsOptional() @IsString() defaultValue?: string;
  @IsOptional() @IsInt() @Min(0) @Max(100) rolloutPercentage?: number;
}

class RolloutDto {
  @IsInt() @Min(0) @Max(100) rolloutPercentage!: number;
}

class LockDto {
  @IsBoolean() locked!: boolean;
}

class StateDto {
  @IsIn(['ACTIVE', 'DEPRECATED', 'RETIRED']) state!: FlagState;
}

class OverrideDto {
  @IsUUID() tenantId!: string;
  @IsString() value!: string;
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsString() expiresAt?: string;
}

@ApiTags('feature-flags')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/feature-flags')
export class FeatureFlagsAdminController {
  constructor(private readonly flags: FeatureFlagsService) {}

  @Get()
  list() {
    return this.flags.listFlags();
  }

  @Post()
  @Audit('feature_flag.create', { resourceType: 'FeatureFlag' })
  create(@Body() dto: CreateFlagDto) {
    return this.flags.createFlag(dto);
  }

  @Post(':key/rollout')
  @Audit('feature_flag.rollout', { resourceType: 'FeatureFlag' })
  @ApiOperation({
    summary:
      'Set percentage rollout. Bucketing is by tenant id so a single tenant ' +
      'stays in once they\'re in — % only goes up. Locked flags refuse changes.',
  })
  rollout(@Param('key') key: string, @Body() dto: RolloutDto) {
    return this.flags.setRollout({ key, rolloutPercentage: dto.rolloutPercentage });
  }

  @Post(':key/lock')
  @Audit('feature_flag.lock', { resourceType: 'FeatureFlag' })
  lock(@Param('key') key: string, @Body() dto: LockDto) {
    return this.flags.setLocked({ key, locked: dto.locked });
  }

  @Post(':key/state')
  @Audit('feature_flag.state', { resourceType: 'FeatureFlag' })
  state(@Param('key') key: string, @Body() dto: StateDto) {
    return this.flags.setState({ key, state: dto.state });
  }

  @Post(':key/overrides')
  @Audit('feature_flag.override', { resourceType: 'FeatureFlagOverride' })
  override(
    @Req() req: Request,
    @Param('key') key: string,
    @Body() dto: OverrideDto,
  ) {
    const user = req.user as { id: string };
    return this.flags.setOverride({ flagKey: key, ...dto, createdBy: user.id });
  }

  @Delete(':key/overrides/:tenantId')
  @Audit('feature_flag.override.clear', { resourceType: 'FeatureFlagOverride' })
  clearOverride(@Param('key') key: string, @Param('tenantId') tenantId: string) {
    return this.flags.clearOverride({ flagKey: key, tenantId });
  }
}

// Tenant-facing evaluation surface — the dashboard + SDKs call this.
@ApiTags('feature-flags')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/feature-flags')
export class FeatureFlagsTenantController {
  constructor(private readonly flags: FeatureFlagsService) {}

  @Get()
  all(@Param('tenantId') tenantId: string) {
    return this.flags.evaluateAll(tenantId);
  }

  @Get(':key')
  evaluate(@Param('tenantId') tenantId: string, @Param('key') key: string) {
    return this.flags.evaluate({ tenantId, key });
  }

  @Get('overrides/list')
  overrides(@Param('tenantId') tenantId: string) {
    return this.flags.listOverridesForTenant(tenantId);
  }
}

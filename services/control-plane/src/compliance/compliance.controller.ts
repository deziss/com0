// Compliance posture endpoints — used by the in-app compliance vault.
// All read endpoints render the document catalog + sub-processor list +
// signal rollup, plus tenant-level toggles. Writes (toggles, residency,
// tier upgrades) are audited because they are SOC 2 evidence.

import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import { ComplianceService } from './compliance.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class TogglesDto {
  @IsOptional() @IsInt() @Min(7) @Max(3650) messageRetentionDays?: number;
  @IsOptional() @IsInt() @Min(30) @Max(3650) auditRetentionDays?: number;
  @IsOptional() @IsBoolean() redactPiiInLogs?: boolean;
  @IsOptional() @IsBoolean() redactPiiInAnalytics?: boolean;
  @IsOptional() @IsBoolean() requireMfaAdmins?: boolean;
  @IsOptional() @IsBoolean() pinDataRegion?: boolean;
}

class ResidencyDto {
  @IsIn(['US', 'EU', 'IN', 'AP'])
  residency!: 'US' | 'EU' | 'IN' | 'AP';
}

class TiersDto {
  @IsArray()
  @ArrayUnique()
  tiers!: ('STANDARD' | 'HIPAA' | 'PCI' | 'FEDRAMP')[];
}

@ApiTags('compliance')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/compliance')
export class ComplianceController {
  constructor(private readonly compliance: ComplianceService) {}

  @Get()
  @ApiOperation({
    summary:
      'Tenant compliance posture: data residency, active tiers, audit/SSO/DEK signals, ' +
      'document catalog, sub-processor list, and configurable toggles. Single fetch for ' +
      'the in-app compliance vault page.',
  })
  get(@Param('tenantId') tenantId: string) {
    return this.compliance.getPosture(tenantId);
  }

  @Patch('toggles')
  @Audit('compliance.toggles_update', { resourceType: 'Tenant' })
  @ApiOperation({ summary: 'Update tenant-level compliance toggles. Audited.' })
  updateToggles(@Param('tenantId') tenantId: string, @Body() dto: TogglesDto) {
    return this.compliance.updateToggles(tenantId, dto);
  }

  @Post('residency')
  @Audit('compliance.residency_change', { resourceType: 'Tenant' })
  @ApiOperation({
    summary:
      'Change the tenant home region for new writes. Existing data is migrated by an ' +
      'async pipeline; expect a re-residency window before full enforcement.',
  })
  setResidency(@Param('tenantId') tenantId: string, @Body() dto: ResidencyDto) {
    return this.compliance.updateResidency(tenantId, dto.residency);
  }

  @Post('tiers')
  @Audit('compliance.tiers_update', { resourceType: 'Tenant' })
  @ApiOperation({
    summary:
      'Set the compliance tiers active on this tenant (HIPAA, PCI, FEDRAMP). STANDARD is ' +
      'always retained. Some tiers require an executed addendum before activation.',
  })
  setTiers(@Param('tenantId') tenantId: string, @Body() dto: TiersDto) {
    return this.compliance.setComplianceTiers(tenantId, dto.tiers);
  }
}

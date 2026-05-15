import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  SmsRateCardsService,
  type TrafficType,
  type Direction,
  type OverrideMode,
} from './sms-rate-cards.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateCardDto {
  @IsString() @MaxLength(40) provider!: string;
  @IsOptional() @IsString() @MaxLength(2) countryCode?: string;
  @IsOptional() @IsString() @MaxLength(10) carrierMccmnc?: string;
  @IsOptional() @IsIn(['MARKETING', 'OTP', 'TRANSACTIONAL', 'ALL']) trafficType?: TrafficType;
  @IsOptional() @IsIn(['OUTBOUND', 'INBOUND']) direction?: Direction;
  @IsNumber() @Min(0) priceMicros!: number;
  @IsOptional() @IsString() @MaxLength(3) currencyCode?: string;
  @IsOptional() @IsNumber() @Min(0) unicodeSurchargeMicros?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1) deliverabilityHint?: number;
  @IsOptional() @IsString() effectiveFrom?: string;
  @IsOptional() @IsString() effectiveUntil?: string;
  @IsOptional() @IsString() source?: string;
  @IsOptional() @IsString() notes?: string;
}

class CreateOverrideDto {
  @IsOptional() @IsString() projectId?: string;
  @IsOptional() @IsString() @MaxLength(2) countryCode?: string;
  @IsIn(['ALLOW', 'DENY', 'PIN']) mode!: OverrideMode;
  @IsString() @MaxLength(40) provider!: string;
  @IsOptional() @IsNumber() priority?: number;
  @IsOptional() @IsString() reason?: string;
}

class ResolveDto {
  @IsString() @MaxLength(2) countryCode!: string;
  @IsOptional() @IsString() @MaxLength(10) carrierMccmnc?: string;
  @IsOptional() @IsIn(['MARKETING', 'OTP', 'TRANSACTIONAL', 'ALL']) trafficType?: TrafficType;
  @IsOptional() @IsString() projectId?: string;
}

// ---------- Admin: rate-card management (platform staff) -----------------

@ApiTags('sms-rate-cards')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/sms-rate-cards')
export class SmsRateCardsAdminController {
  constructor(private readonly cards: SmsRateCardsService) {}

  @Get()
  list(
    @Query('provider') provider?: string,
    @Query('countryCode') countryCode?: string,
    @Query('trafficType') trafficType?: TrafficType,
  ) {
    return this.cards.listCards({ provider, countryCode, trafficType });
  }

  @Post()
  @Audit('sms_rate_card.create', { resourceType: 'SmsRateCard' })
  create(@Body() dto: CreateCardDto) {
    return this.cards.createCard(dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('sms_rate_card.expire', { resourceType: 'SmsRateCard' })
  async expire(@Param('id') id: string) {
    await this.cards.expireCard(id);
  }

  @Get('decisions')
  @ApiOperation({ summary: 'Inspect the cached routing decisions table.' })
  listDecisions(@Query('countryCode') countryCode?: string) {
    return this.cards.listDecisions({ countryCode });
  }

  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Recompute the routing-decision cache. Called by daily cron and on ' +
      'every rate-card edit; manually triggerable from the admin console.',
  })
  refresh(@Query('countryCode') countryCode?: string) {
    return this.cards.refresh({ countryCode });
  }
}

// ---------- Tenant: routing overrides + resolve --------------------------

@ApiTags('sms-rate-cards')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/sms-routing')
export class SmsRoutingTenantController {
  constructor(private readonly cards: SmsRateCardsService) {}

  @Get('overrides')
  listOverrides(@Param('tenantId') tenantId: string) {
    return this.cards.listOverrides(tenantId);
  }

  @Post('overrides')
  @Audit('sms_routing_override.create', { resourceType: 'SmsRoutingOverride' })
  createOverride(@Param('tenantId') tenantId: string, @Body() dto: CreateOverrideDto) {
    return this.cards.createOverride(tenantId, dto);
  }

  @Delete('overrides/:id')
  @HttpCode(204)
  @Audit('sms_routing_override.delete', { resourceType: 'SmsRoutingOverride' })
  async deleteOverride(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.cards.deleteOverride(tenantId, id);
  }

  @Post('resolve')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Resolve the chosen provider for a hypothetical send. Used by the ' +
      'dashboard cost-preview widget and by integration tests.',
  })
  resolve(@Param('tenantId') tenantId: string, @Body() dto: ResolveDto) {
    return this.cards.resolveForTenant({
      tenantId,
      projectId: dto.projectId,
      countryCode: dto.countryCode,
      carrierMccmnc: dto.carrierMccmnc,
      trafficType: dto.trafficType,
    });
  }
}

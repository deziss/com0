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
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  PromoCodesService,
  type PromoKind,
} from './promo-codes.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateCodeDto {
  @IsString() code!: string;
  @IsOptional() @IsString() description?: string;
  @IsIn(['PERCENT_OFF', 'AMOUNT_OFF', 'TRIAL_EXTEND_DAYS', 'CREDIT', 'PLAN_LOCK'])
  kind!: PromoKind;
  @IsInt() @Min(1) value!: number;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
  @IsOptional() @IsString() validFrom?: string;
  @IsOptional() @IsString() validUntil?: string;
  @IsOptional() @IsInt() @Min(1) maxRedemptions?: number;
  @IsOptional() @IsInt() @Min(1) maxPerTenant?: number;
}

class StateDto {
  @IsIn(['ACTIVE', 'PAUSED']) state!: 'ACTIVE' | 'PAUSED';
}

class RedeemDto {
  @IsString() code!: string;
  @IsOptional() @IsInt() @Min(0) centsApplied?: number;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

@ApiTags('promo-codes')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/promo-codes')
export class PromoCodesAdminController {
  constructor(private readonly promo: PromoCodesService) {}

  @Get()
  list() {
    return this.promo.list();
  }

  @Post()
  @Audit('promo.create', { resourceType: 'PromoCode' })
  create(@Req() req: Request, @Body() dto: CreateCodeDto) {
    const user = req.user as { id: string };
    return this.promo.create({ ...dto, createdBy: user.id });
  }

  @Post(':id/state')
  @Audit('promo.state', { resourceType: 'PromoCode' })
  setState(@Param('id') id: string, @Body() dto: StateDto) {
    return this.promo.setState({ id, state: dto.state });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.promo.get(id);
  }

  @Get('by-code/:code')
  byCode(@Param('code') code: string) {
    return this.promo.findByCode(code);
  }
}

@ApiTags('promo-codes')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/promo')
export class PromoCodesTenantController {
  constructor(private readonly promo: PromoCodesService) {}

  @Post('redeem')
  @Audit('promo.redeem', { resourceType: 'PromoRedemption' })
  @ApiOperation({
    summary:
      'Atomic redemption. Validates window + global cap + per-tenant cap, ' +
      'increments counters in a single UPDATE with cap-check in WHERE, ' +
      'then inserts the redemption row. Returns the resolved promo + the ' +
      'redemption descriptor the caller applies (e.g. billing credit, trial ' +
      'extension).',
  })
  redeem(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: RedeemDto,
  ) {
    const user = req.user as { id: string };
    return this.promo.redeem({ tenantId, ...dto, redeemedBy: user.id });
  }

  @Get('redemptions')
  redemptions(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.promo.redemptionsForTenant({
      tenantId,
      limit: limit ? Number(limit) : undefined,
    });
  }
}

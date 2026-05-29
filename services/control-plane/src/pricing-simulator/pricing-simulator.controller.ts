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
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  PricingSimulatorService,
  type QuoteChannel,
  type QuoteFor,
  type QuoteLineInput,
  type QuoteStatus,
} from './pricing-simulator.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class SimulateDto {
  @IsArray() @ArrayMinSize(1) lines!: QuoteLineInput[];
  @IsOptional() @IsUUID() planId?: string;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsInt() @Min(0) @Max(5000) discountBps?: number;
}

class SaveQuoteDto {
  @IsIn(['PROSPECT', 'TENANT']) quoteFor!: QuoteFor;
  @IsString() name!: string;
  @IsArray() @ArrayMinSize(1) lines!: QuoteLineInput[];
  @IsOptional() @IsUUID() planId?: string;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsInt() @Min(0) @Max(5000) discountBps?: number;
  @IsOptional() @IsString() expiresAt?: string;
  @IsOptional() @IsString() notes?: string;
}

class SetStatusDto {
  @IsIn(['DRAFT', 'SENT', 'ACCEPTED', 'EXPIRED']) status!: QuoteStatus;
}

// Public-ish: the marketing site's cost calculator calls this. Throttle
// via the global throttler — no JWT required because we never persist.
@ApiTags('pricing-simulator')
@Controller('pricing-simulator')
export class PricingSimulatorPublicController {
  constructor(private readonly pricing: PricingSimulatorService) {}

  @Post('simulate')
  @ApiOperation({
    summary:
      'Stateless price quote. Marketing site cost calculator uses this; no ' +
      'authentication, no persistence. For saved deal quotes use the ' +
      'authenticated /tenants/:id/pricing endpoints.',
  })
  simulate(@Body() dto: SimulateDto) {
    return this.pricing.simulate(dto);
  }
}

// Authenticated CRUD over saved quotes.
@ApiTags('pricing-simulator')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/pricing')
export class PricingSimulatorController {
  constructor(private readonly pricing: PricingSimulatorService) {}

  @Post('simulate')
  simulate(@Body() dto: SimulateDto) {
    return this.pricing.simulate(dto);
  }

  @Post('quotes')
  @Audit('pricing.quote.save', { resourceType: 'PricingQuote' })
  save(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: SaveQuoteDto,
  ) {
    const user = req.user as { id: string };
    return this.pricing.saveQuote({
      ...dto,
      tenantId,
      createdBy: user.id,
    });
  }

  @Get('quotes')
  list(@Param('tenantId') tenantId: string) {
    return this.pricing.listQuotes({ tenantId });
  }

  @Get('quotes/:id')
  get(@Param('id') id: string) {
    return this.pricing.getQuote(id);
  }

  @Post('quotes/:id/status')
  @Audit('pricing.quote.status', { resourceType: 'PricingQuote' })
  setStatus(@Param('id') id: string, @Body() dto: SetStatusDto) {
    return this.pricing.setStatus({ quoteId: id, status: dto.status });
  }
}

// Internal sales-team view of all quotes (prospect + tenant).
@ApiTags('pricing-simulator')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/pricing/quotes')
export class PricingSimulatorAdminController {
  constructor(private readonly pricing: PricingSimulatorService) {}

  @Get()
  list(@Query('tenantId') tenantId?: string) {
    return this.pricing.listQuotes({ tenantId });
  }
}

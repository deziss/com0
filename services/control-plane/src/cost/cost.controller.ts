// Cost calculator endpoints.

import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CostService } from './cost.service.js';
import type { RateChannel } from './rate-cards.js';

const CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE', 'RCS'] as const;

class EstimateDto {
  @IsIn(CHANNELS) channel!: RateChannel;
  @IsString() countryCode!: string;
  @IsInt() @Min(1) volume!: number;
  @IsOptional() @IsString() @MaxLength(2048) smsBody?: string;
  @IsOptional() @IsInt() @Min(1) voiceMinutes?: number;
}

class EstimateManyDto {
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => EstimateDto)
  items!: EstimateDto[];
}

@ApiTags('cost')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/cost')
export class CostController {
  constructor(private readonly cost: CostService) {}

  @Get('catalog')
  @ApiOperation({
    summary:
      'Channels + countries we have rate cards for. Use this to populate the country ' +
      'picker in the cost calculator instead of hardcoding ISO codes on the client.',
  })
  catalog() {
    return this.cost.catalog();
  }

  @Post('estimate')
  @ApiOperation({
    summary:
      'Estimate cost for a single send: per-provider breakdown (provider cost + Com0 margin), ' +
      'tax, and total. The cheapest provider is flagged as `recommended`.',
  })
  estimate(@Param('tenantId') tenantId: string, @Body() dto: EstimateDto) {
    return this.cost.estimate({ tenantId, ...dto });
  }

  @Post('estimate/batch')
  @ApiOperation({
    summary:
      'Estimate cost for up to 50 candidate sends in one call. Useful for the cost ' +
      'optimizer dashboard that compares "what if we switched provider/country/template?".',
  })
  estimateMany(@Param('tenantId') tenantId: string, @Body() dto: EstimateManyDto) {
    return this.cost.estimateMany(tenantId, dto.items);
  }
}

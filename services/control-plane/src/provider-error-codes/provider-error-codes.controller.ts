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
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import {
  ProviderErrorCodesService,
  type CanonicalCode,
  type UnknownStatus,
} from './provider-error-codes.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const CANONICAL_CODES = [
  'INVALID_DESTINATION',
  'UNDELIVERABLE_TEMPORARY',
  'UNDELIVERABLE_PERMANENT',
  'BLOCKED_BY_CARRIER',
  'OPT_OUT',
  'RATE_LIMITED',
  'AUTH',
  'PROVIDER_OUTAGE',
  'COMPLIANCE',
  'UNKNOWN',
] as const;

class UpsertMappingDto {
  @IsString() provider!: string;
  @IsString() channel!: string;
  @IsString() code!: string;
  @IsIn(CANONICAL_CODES) canonicalCode!: CanonicalCode;
  @IsBoolean() retryable!: boolean;
  @IsOptional() @IsInt() @Min(0) maxRetries?: number;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() docsUrl?: string;
}

class PromoteMappingDto {
  @IsIn(CANONICAL_CODES) canonicalCode!: CanonicalCode;
  @IsBoolean() retryable!: boolean;
  @IsOptional() @IsInt() @Min(0) maxRetries?: number;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() docsUrl?: string;
}

class ResolveDto {
  @IsString() provider!: string;
  @IsString() channel!: string;
  @IsString() code!: string;
  @IsOptional() @IsString() sampleMessage?: string;
}

@ApiTags('provider-error-codes')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/provider-error-codes')
export class ProviderErrorCodesController {
  constructor(private readonly svc: ProviderErrorCodesService) {}

  // ---------- Mapping management -------------------------------------------

  @Get()
  list(
    @Query('provider') provider?: string,
    @Query('channel') channel?: string,
    @Query('canonicalCode') canonicalCode?: CanonicalCode,
  ) {
    return this.svc.listMappings({ provider, channel, canonicalCode });
  }

  @Post()
  @Audit('provider_error_codes.upsert', { resourceType: 'ProviderErrorCode' })
  upsert(@Body() dto: UpsertMappingDto) {
    return this.svc.upsertMapping(dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('provider_error_codes.delete', { resourceType: 'ProviderErrorCode' })
  async delete(@Param('id') id: string) {
    await this.svc.deleteMapping(id);
  }

  // ---------- Coverage stats -----------------------------------------------

  @Get('coverage')
  @ApiOperation({ summary: 'Per-provider/channel observation counts.' })
  coverage() {
    return this.svc.coverageStats();
  }

  // ---------- Unknown code queue -------------------------------------------

  @Get('unknown')
  @ApiOperation({
    summary: 'Codes seen in production that have no mapping yet. Triage daily.',
  })
  listUnknown(@Query('status') status?: UnknownStatus) {
    return this.svc.listUnknown(status);
  }

  @Post('unknown/:id/promote')
  @Audit('provider_error_codes.promote', { resourceType: 'ProviderErrorCode' })
  @ApiOperation({ summary: 'Map an unknown code to a canonical category and remove it from the queue.' })
  promote(@Param('id') id: string, @Body() dto: PromoteMappingDto) {
    return this.svc.promoteUnknown(id, dto);
  }

  @Post('unknown/:id/ignore')
  @HttpCode(200)
  @Audit('provider_error_codes.ignore', { resourceType: 'ProviderErrorCode' })
  ignore(@Param('id') id: string) {
    return this.svc.ignoreUnknown(id);
  }
}

// ---------- Internal: dispatcher resolve ---------------------------------

@ApiTags('provider-error-codes')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/provider-error-codes')
export class ProviderErrorCodesInternalController {
  constructor(private readonly svc: ProviderErrorCodesService) {}

  @Post('resolve')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Dispatcher RPC: resolve a provider+channel+code to canonical category ' +
      'and retry policy. Bumps observed_count. Logs unknown codes automatically.',
  })
  resolve(@Body() dto: ResolveDto) {
    return this.svc.resolve(dto);
  }
}

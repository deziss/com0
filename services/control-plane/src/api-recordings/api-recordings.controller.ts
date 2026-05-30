import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { ApiRecordingsService } from './api-recordings.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class UpdateConfigDto {
  @IsOptional() @IsInt() @Min(0) @Max(10000) sampleRateBps?: number;
  @IsOptional() @IsBoolean() captureAllErrors?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(168) retentionHours?: number;
  @IsOptional() @IsArray() redactBodyKeys?: string[];
}

@ApiTags('api-recordings')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/api-recordings')
export class ApiRecordingsController {
  constructor(private readonly rec: ApiRecordingsService) {}

  @Get('config')
  config(@Param('tenantId') tenantId: string) {
    return this.rec.getConfig(tenantId);
  }

  @Post('config')
  @Audit('api_recording.config.update', { resourceType: 'ApiRecordingConfig' })
  @ApiOperation({
    summary:
      'Update sampling + retention + body-redaction config. sampleRateBps ' +
      'is basis-points (100 = 1%). Errors are captured at 100% when ' +
      'captureAllErrors is true, regardless of sampleRateBps.',
  })
  updateConfig(@Param('tenantId') tenantId: string, @Body() dto: UpdateConfigDto) {
    return this.rec.updateConfig({ tenantId, ...dto });
  }

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('limit') limit?: string,
    @Query('errorsOnly') errorsOnly?: string,
    @Query('pathPrefix') pathPrefix?: string,
  ) {
    return this.rec.list({
      tenantId,
      limit: limit ? Number(limit) : undefined,
      onlyErrors: errorsOnly === 'true',
      pathPrefix,
    });
  }

  @Get('by-request-id')
  byRequestId(@Param('tenantId') tenantId: string, @Query('requestId') requestId: string) {
    return this.rec.findByRequestId({ tenantId, requestId });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.rec.get({ tenantId, id });
  }
}

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { Request } from 'express';
import { BulkService, type BulkChannel } from './bulk.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class BulkRowDto {
  @IsString() recipient!: string;
  @IsOptional() @IsObject() variables?: Record<string, unknown>;
}

class CreateInlineDto {
  @IsString() @MaxLength(120) name!: string;
  @IsIn(['EMAIL', 'SMS', 'WHATSAPP', 'PUSH']) channel!: BulkChannel;
  @IsOptional() @IsUUID() templateId?: string;
  @IsOptional() @IsUUID() senderId?: string;
  @IsOptional() @IsInt() @Min(0) @Max(60_000) ratePerMinute?: number;
  @IsOptional() @IsInt() @Min(0) @Max(23) windowStartHour?: number;
  @IsOptional() @IsInt() @Min(0) @Max(23) windowEndHour?: number;
  @IsOptional() @IsString() startAt?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => BulkRowDto)
  rows!: BulkRowDto[];
}

class CreateCsvDto {
  @IsString() @MaxLength(120) name!: string;
  @IsIn(['EMAIL', 'SMS', 'WHATSAPP', 'PUSH']) channel!: BulkChannel;
  @IsString() csv!: string;                    // ≤ 50 MB enforced upstream
  @IsOptional() @IsUUID() templateId?: string;
  @IsOptional() @IsUUID() senderId?: string;
  @IsOptional() @IsInt() @Min(0) @Max(60_000) ratePerMinute?: number;
  @IsOptional() @IsInt() @Min(0) @Max(23) windowStartHour?: number;
  @IsOptional() @IsInt() @Min(0) @Max(23) windowEndHour?: number;
  @IsOptional() @IsString() startAt?: string;
}

@ApiTags('bulk')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/bulk-jobs')
export class BulkController {
  constructor(private readonly bulk: BulkService) {}

  @Get()
  @ApiOperation({ summary: 'List bulk jobs in this project, latest first.' })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    return this.bulk.list(tenantId, projectId, {
      status,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get(':jobId')
  @ApiOperation({ summary: 'Get one bulk job, including aggregate counters.' })
  get(@Param('tenantId') tenantId: string, @Param('jobId') jobId: string) {
    return this.bulk.get(tenantId, jobId);
  }

  @Post('inline')
  @Audit('bulk.create_inline', { resourceType: 'BulkJob' })
  @ApiOperation({
    summary:
      'Create a bulk job with rows in the API call body (≤ 1000 rows). Returns immediately with ' +
      'the rows already validated + scheduled — the drip-runner picks them up on its next tick.',
  })
  createInline(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateInlineDto,
  ) {
    const user = req.user as { id: string };
    return this.bulk.createInline({ tenantId, projectId, ...dto, createdBy: user.id });
  }

  @Post('csv')
  @Audit('bulk.create_csv', { resourceType: 'BulkJob' })
  @ApiOperation({
    summary:
      'Create a bulk job from a CSV body. Header row required; "recipient" or "to" column ' +
      'identifies the recipient, every other column becomes a per-row template variable.',
  })
  createCsv(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateCsvDto,
  ) {
    const user = req.user as { id: string };
    return this.bulk.createFromCsvS3({ tenantId, projectId, ...dto, createdBy: user.id });
  }

  @Post(':jobId/pause')
  @HttpCode(200)
  @Audit('bulk.pause', { resourceType: 'BulkJob' })
  pause(@Param('tenantId') tenantId: string, @Param('jobId') jobId: string) {
    return this.bulk.pause(tenantId, jobId);
  }

  @Post(':jobId/resume')
  @HttpCode(200)
  @Audit('bulk.resume', { resourceType: 'BulkJob' })
  resume(@Param('tenantId') tenantId: string, @Param('jobId') jobId: string) {
    return this.bulk.resume(tenantId, jobId);
  }

  @Post(':jobId/cancel')
  @HttpCode(200)
  @Audit('bulk.cancel', { resourceType: 'BulkJob' })
  @ApiOperation({
    summary:
      'Cancel a job and skip any not-yet-sent rows. Already-queued rows go through; rows past ' +
      'this point are marked SKIPPED.',
  })
  cancel(@Param('tenantId') tenantId: string, @Param('jobId') jobId: string) {
    return this.bulk.cancel(tenantId, jobId);
  }
}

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
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import {
  DataExportsService,
  type ExportType,
  type ExportFormat,
  type ExportDestination,
  type ExportStatus,
} from './data-exports.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const EXPORT_TYPES = [
  'CONTACTS','MESSAGES','CONVERSATIONS','AUDIT',
  'SUPPRESSION','BILLING','DNC_EVENTS','FULL',
] as const;

const FORMATS = ['CSV','NDJSON'] as const;

const DESTINATIONS = [
  'COM0_S3','TENANT_S3','SFTP','GCS','AZURE_BLOB',
] as const;

class CreateExportDto {
  @IsOptional() @IsUUID() projectId?: string;
  @IsIn(EXPORT_TYPES) exportType!: ExportType;
  @IsOptional() @IsIn(FORMATS) format?: ExportFormat;
  @IsOptional() @IsString() dateFrom?: string;
  @IsOptional() @IsString() dateTo?: string;
  @IsOptional() @IsIn(DESTINATIONS) destination?: ExportDestination;
  @IsOptional() @IsString() destinationConfigEnc?: string;
  @IsOptional() @IsBoolean() encrypt?: boolean;
}

class CreateScheduleDto {
  @IsOptional() @IsUUID() projectId?: string;
  @IsString() name!: string;
  @IsIn(EXPORT_TYPES) exportType!: ExportType;
  @IsOptional() @IsIn(FORMATS) format?: ExportFormat;
  @IsOptional() @IsIn(DESTINATIONS) destination?: ExportDestination;
  @IsOptional() @IsString() destinationConfigEnc?: string;
  @IsOptional() @IsBoolean() encrypt?: boolean;
  @IsString() cronExpression!: string;
  @IsOptional() @IsString() lookbackPeriod?: string;
}

class SetEnabledDto {
  @IsBoolean() enabled!: boolean;
}

// ---------- Tenant-facing ------------------------------------------------

@ApiTags('data-exports')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/data-exports')
export class DataExportsController {
  constructor(private readonly svc: DataExportsService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('status') status?: ExportStatus,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listExports(tenantId, status, limit ? parseInt(limit, 10) : 50);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.getExport(id, tenantId);
  }

  @Post()
  @Audit('data_export.create', { resourceType: 'DataExport' })
  @ApiOperation({ summary: 'Queue a one-time data export.' })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateExportDto) {
    return this.svc.createExport({ tenantId, ...dto, trigger: 'MANUAL' });
  }

  @Get(':id/files')
  listFiles(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.listFiles(id, tenantId);
  }

  // ---------- Schedules ----------------------------------------------------

  @Get('schedules')
  listSchedules(@Param('tenantId') tenantId: string) {
    return this.svc.listSchedules(tenantId);
  }

  @Post('schedules')
  @Audit('data_export.schedule.create', { resourceType: 'DataExportSchedule' })
  createSchedule(@Param('tenantId') tenantId: string, @Body() dto: CreateScheduleDto) {
    return this.svc.createSchedule({ tenantId, ...dto });
  }

  @Post('schedules/:id/enabled')
  @HttpCode(200)
  @Audit('data_export.schedule.set_enabled', { resourceType: 'DataExportSchedule' })
  setEnabled(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: SetEnabledDto,
  ) {
    return this.svc.setScheduleEnabled(id, tenantId, dto.enabled);
  }

  @Delete('schedules/:id')
  @HttpCode(204)
  @Audit('data_export.schedule.delete', { resourceType: 'DataExportSchedule' })
  async deleteSchedule(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.svc.deleteSchedule(id, tenantId);
  }
}

// ---------- Internal: export worker callbacks ----------------------------

@ApiTags('data-exports')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/data-exports')
export class DataExportsInternalController {
  constructor(private readonly svc: DataExportsService) {}

  @Post(':id/running')
  @HttpCode(200)
  @ApiOperation({ summary: 'Export worker: mark export as RUNNING.' })
  markRunning(@Param('id') id: string) {
    return this.svc.markRunning(id);
  }

  @Post(':id/completed')
  @HttpCode(200)
  @ApiOperation({ summary: 'Export worker: mark export as COMPLETED with stats + download URL.' })
  markCompleted(
    @Param('id') id: string,
    @Body() body: {
      rowsExported: number;
      bytesWritten: number;
      downloadUrl?: string;
      downloadUrlExpiresAt?: string;
    },
  ) {
    return this.svc.markCompleted(id, body);
  }

  @Post(':id/failed')
  @HttpCode(200)
  markFailed(@Param('id') id: string, @Body() body: { error: string }) {
    return this.svc.markFailed(id, body.error);
  }

  @Post(':id/files')
  @HttpCode(200)
  addFilePart(
    @Param('id') exportId: string,
    @Body() body: {
      partNum: number;
      storageKey: string;
      bytes?: number;
      rows?: number;
      checksumSha256?: string;
    },
  ) {
    return this.svc.addFilePart(exportId, body);
  }

  @Post('sweep-expired')
  @HttpCode(200)
  sweepExpired() {
    return this.svc.sweepExpired();
  }
}

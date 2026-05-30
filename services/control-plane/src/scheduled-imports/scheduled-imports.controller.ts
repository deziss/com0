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
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import type { Request } from 'express';
import {
  ScheduledImportsService,
  type FileFormat,
  type SourceKind,
} from './scheduled-imports.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateScheduleDto {
  @IsString() name!: string;
  @IsIn(['S3', 'SFTP', 'HTTPS_GET']) sourceKind!: SourceKind;
  @IsObject() sourceConfig!: Record<string, unknown>;
  @IsIn(['CSV', 'JSONL', 'TSV']) fileFormat!: FileFormat;
  @IsOptional() @IsUUID() csvMappingId?: string;
  @IsString() cronExpr!: string;
  @IsOptional() @IsString() timezone?: string;
}

class ToggleDto {
  @IsBoolean() enabled!: boolean;
}

@ApiTags('scheduled-imports')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/scheduled-imports')
export class ScheduledImportsController {
  constructor(private readonly imports: ScheduledImportsService) {}

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.imports.list({ tenantId, projectId });
  }

  @Post()
  @Audit('scheduled_import.create', { resourceType: 'ScheduledImport' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateScheduleDto,
  ) {
    const user = req.user as { id: string };
    return this.imports.create({
      tenantId,
      projectId,
      ...dto,
      createdBy: user.id,
    });
  }

  @Post(':id/toggle')
  @Audit('scheduled_import.toggle', { resourceType: 'ScheduledImport' })
  toggle(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ToggleDto,
  ) {
    return this.imports.setEnabled({ tenantId, id, enabled: dto.enabled });
  }

  @Post(':id/run-now')
  @ApiOperation({
    summary:
      'Trigger an off-cycle run. Useful when the upstream fixed a bad ' +
      'CSV and you want the next ingest to pick it up immediately.',
  })
  @Audit('scheduled_import.run_now', { resourceType: 'ScheduledImport' })
  runNow(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.imports.runNow({ tenantId, id });
  }

  @Get(':id/runs')
  runs(@Param('id') id: string) {
    return this.imports.runs(id);
  }

  @Delete(':id')
  @Audit('scheduled_import.delete', { resourceType: 'ScheduledImport' })
  remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.imports.delete({ tenantId, id });
  }
}

import {
  Controller, Get, Post, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import { ContactImportsService } from './contact-imports.service.js';

class CreateImportJobDto {
  @IsString() name!: string;
  @IsString() fileKey!: string;
  @IsOptional() @IsInt() fileSizeBytes?: number;
  @IsOptional() @IsObject() columnMapping?: Record<string, string>;
  @IsOptional() @IsObject() optionsJson?: Record<string, any>;
  @IsString() createdBy!: string;
  @IsString() tenantId!: string;
}

class SuggestMappingDto {
  @IsString() tenantId!: string;
  @IsArray() @IsString({ each: true }) headers!: string[];
}

class PreviewImportDto {
  @IsString() tenantId!: string;
  @IsObject() columnMap!: Record<string, string>;
  @IsArray() rows!: Record<string, string>[];
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/contact-imports')
export class ContactImportsController {
  constructor(private readonly svc: ContactImportsService) {}

  @Post('upload-token')
  @HttpCode(HttpStatus.CREATED)
  uploadToken(@Param('projectId') projectId: string, @Body('contentType') ct?: string) {
    return this.svc.createUploadToken(projectId, ct);
  }

  @Get()
  list(
    @Param('projectId') projectId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listJobs(projectId, {
      limit:  limit  ? parseInt(limit,  10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Get(':id')
  get(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.getJob(id, projectId);
  }

  @Post()
  create(@Param('projectId') projectId: string, @Body() body: CreateImportJobDto) {
    return this.svc.createJob(projectId, body.tenantId, body.createdBy, body);
  }

  // Pre-flight: dashboard parses CSV headers client-side and posts them
  // here; we return the best matching saved template + auto-inferred map.
  @Post('suggest-mapping')
  @HttpCode(HttpStatus.OK)
  suggestMapping(@Body() body: SuggestMappingDto) {
    return this.svc.suggestMapping(body.tenantId, body.headers);
  }

  // Pre-flight: render the first 20 rows under a candidate map. Returns
  // unmapped headers + missing required fields so the dashboard can refuse
  // to start the job if (e.g.) no email column is mapped.
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  preview(@Body() body: PreviewImportDto) {
    return this.svc.previewImport(body.tenantId, {
      columnMap: body.columnMap,
      rows: body.rows,
    });
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.cancelJob(id, projectId);
  }

  @Get(':id/errors')
  errors(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.getErrors(id, projectId);
  }
}

@Controller('internal/contact-imports')
export class ContactImportsInternalController {
  constructor(private readonly svc: ContactImportsService) {}

  @Post('claim')
  @HttpCode(HttpStatus.OK)
  claim() {
    return this.svc.claimPendingJob();
  }

  @Post(':id/row-count')
  @HttpCode(HttpStatus.NO_CONTENT)
  setRowCount(@Param('id') id: string, @Body('rowCount') rowCount: number) {
    return this.svc.setRowCount(id, rowCount);
  }

  @Post(':id/counters')
  @HttpCode(HttpStatus.NO_CONTENT)
  incrementCounters(
    @Param('id') id: string,
    @Body() body: {
      processed?: number; created?: number; updated?: number;
      skipped?: number; failed?: number;
    },
  ) {
    return this.svc.incrementCounters(id, body);
  }

  @Post(':id/errors')
  @HttpCode(HttpStatus.NO_CONTENT)
  logError(
    @Param('id') id: string,
    @Body() body: { rowNum: number; rawData: Record<string, any>; errorMsg: string },
  ) {
    return this.svc.logRowError(id, body.rowNum, body.rawData, body.errorMsg);
  }

  @Post(':id/complete')
  @HttpCode(HttpStatus.NO_CONTENT)
  complete(@Param('id') id: string) {
    return this.svc.completeJob(id);
  }

  @Post(':id/fail')
  @HttpCode(HttpStatus.NO_CONTENT)
  fail(@Param('id') id: string, @Body('errorMsg') errorMsg: string) {
    return this.svc.failJob(id, errorMsg);
  }
}

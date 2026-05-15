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
import { IsIn, IsObject, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { KbIngestionService, type SourceKind } from './kb-ingestion.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class ScheduleDto {
  @IsUUID() knowledgeBaseId!: string;
  @IsIn(['NOTION', 'CONFLUENCE', 'DRIVE', 'SLACK', 'WEB', 'UPLOAD', 'GITHUB', 'ZENDESK'])
  sourceKind!: SourceKind;
  @IsObject() sourceConfig!: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(120) revisitCron?: string;
}

@ApiTags('kb-ingestion')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/kb-ingestion')
export class KbIngestionController {
  constructor(private readonly jobs: KbIngestionService) {}

  @Get('jobs/by-kb/:kbId')
  @ApiOperation({
    summary:
      'List recent ingestion jobs for a knowledge base, with per-doc deltas + cumulative ' +
      'embedding-token spend. Backs the KB detail page\'s "last sync" tile.',
  })
  list(@Param('tenantId') tenantId: string, @Param('kbId') kbId: string) {
    return this.jobs.listForKb(tenantId, kbId);
  }

  @Get('jobs/:id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.jobs.get(tenantId, id);
  }

  @Post('jobs')
  @HttpCode(202)
  @Audit('kb_ingestion.schedule', { resourceType: 'KnowledgeBase' })
  @ApiOperation({
    summary:
      'Queue a new ingestion job. Pass `revisitCron` to make it recurring (e.g. ' +
      '"0 4 * * 1" = Monday 4 AM UTC); omit for a one-shot. Embedding spend is reported ' +
      'per-document so the dashboard can surface the cost of a re-sync before scheduling it.',
  })
  schedule(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: ScheduleDto,
  ) {
    const user = req.user as { id: string };
    return this.jobs.schedule({ tenantId, projectId, ...dto, triggeredBy: user.id });
  }
}

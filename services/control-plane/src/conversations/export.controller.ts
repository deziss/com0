import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import type { Response } from 'express';
import { ConversationExportService, type ExportFormat } from './export.service.js';

@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/conversations/:conversationId/export')
export class ConversationExportController {
  constructor(private readonly exporter: ConversationExportService) {}

  @Get()
  @ApiOperation({
    summary:
      'Download a single-conversation transcript. `format` ∈ {json, markdown, html}; ' +
      '`includeNotes=false` strips internal operator notes for customer-facing copies.',
  })
  async export(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
    @Query('format') format: ExportFormat = 'markdown',
    @Query('includeNotes') includeNotes?: string,
    @Res() res?: Response,
  ) {
    const out = await this.exporter.export({
      tenantId,
      projectId,
      conversationId,
      format,
      includeNotes: includeNotes !== 'false',
    });
    res!.setHeader('Content-Type', out.contentType);
    res!.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res!.send(out.body);
  }
}

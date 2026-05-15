// Conversation auto-summary endpoint.

import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ConversationSummaryService } from './summary.service.js';

@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/conversations/:conversationId/summary')
export class ConversationSummaryController {
  constructor(private readonly summary: ConversationSummaryService) {}

  @Get()
  @ApiOperation({
    summary:
      'Get the AI summary for a conversation. Returns the cached summary if it is fresh ' +
      '(< 5 min old); otherwise regenerates from the latest messages.',
  })
  get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
    @Query('force') force?: string,
  ) {
    return this.summary.getOrGenerate(tenantId, projectId, conversationId, {
      force: force === '1' || force === 'true',
    });
  }

  @Post('regenerate')
  @ApiOperation({
    summary:
      'Force-regenerate the summary even if a fresh cached version exists. The dashboard\'s ' +
      '"Refresh summary" button calls this; agents call it after substantial new context.',
  })
  regenerate(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
  ) {
    return this.summary.generate(tenantId, projectId, conversationId);
  }
}

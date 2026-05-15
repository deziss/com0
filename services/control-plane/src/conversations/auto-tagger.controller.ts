import { Controller, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ConversationAutoTaggerService } from './auto-tagger.service.js';

@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/conversations')
export class ConversationAutoTaggerController {
  constructor(private readonly tagger: ConversationAutoTaggerService) {}

  @Post(':conversationId/auto-tag')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Re-tag a conversation: walk recent inbound messages, classify intent + topic via the AI ' +
      'plane, persist on the conversation row. Cached 6 h; pass `?force=1` to override.',
  })
  one(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
    @Query('force') force?: string,
  ) {
    return this.tagger.tagOne(tenantId, projectId, conversationId, {
      force: force === '1' || force === 'true',
    });
  }

  @Post('auto-tag/backfill')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Backfill labels for the most-recently-active untagged conversations. Bounded by `limit` ' +
      '(default 50, max 500) so a fresh tenant does not burn the LLM budget on stale threads.',
  })
  backfill(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('limit') limit?: string,
  ) {
    return this.tagger.backfill(tenantId, projectId, limit ? Number(limit) : 50);
  }
}

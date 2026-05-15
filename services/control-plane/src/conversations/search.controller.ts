import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ConversationSearchService, type ChannelKind } from './search.service.js';

@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/conversations/search')
export class ConversationSearchController {
  constructor(private readonly search: ConversationSearchService) {}

  @Get()
  @ApiOperation({
    summary:
      'Full-text search across conversation messages with channel + state filters. Returns ' +
      'conversations grouped, with up to 3 matched message snippets per row. Backed by ' +
      'OpenSearch with a Postgres fallback when OS is unreachable.',
  })
  run(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('q') q: string,
    @Query('channels') channels?: string,
    @Query('states') states?: string,
    @Query('contactId') contactId?: string,
    @Query('since') since?: string,
    @Query('until') until?: string,
    @Query('limit') limit?: string,
  ) {
    return this.search.search(tenantId, projectId, {
      query: q ?? '',
      channels: channels ? (channels.split(',') as ChannelKind[]) : undefined,
      states: states ? states.split(',') : undefined,
      contactId,
      since,
      until,
      limit: limit ? Number(limit) : undefined,
    });
  }
}

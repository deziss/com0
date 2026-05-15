// Suggested-replies endpoints.

import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsInt, IsNumber, IsString, Max, MaxLength, Min } from 'class-validator';
import { SuggestedRepliesService } from './suggested-replies.service.js';

class SelectionDto {
  @IsInt() @Min(0) @Max(20) suggestionIndex!: number;
  @IsString() modelKey!: string;
  @IsString() @MaxLength(8000) sentText!: string;
  @IsNumber() @Min(0) editDistance!: number;
}

@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/conversations/:conversationId/suggested-replies')
export class SuggestedRepliesController {
  constructor(private readonly replies: SuggestedRepliesService) {}

  @Get()
  @ApiOperation({
    summary:
      'Get 2–4 candidate replies for the current conversation. Cached 10 min per ' +
      '(conversation, latest-inbound). Falls back to a generic heuristic if the AI plane is down.',
  })
  get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
    @Query('force') force?: string,
  ) {
    return this.replies.getSuggestions(tenantId, projectId, conversationId, {
      force: force === '1' || force === 'true',
    });
  }

  @Post('select')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Record which suggestion an operator chose. Feeds the reinforcement loop that ranks ' +
      'future suggestions; we do not store the literal sent text — only an index + edit ' +
      'distance — so this is safe under HIPAA.',
  })
  async select(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
    @Body() dto: SelectionDto,
  ) {
    await this.replies.recordSelection(tenantId, projectId, conversationId, dto);
  }
}

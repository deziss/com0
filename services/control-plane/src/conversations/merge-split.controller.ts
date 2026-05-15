import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { ConversationMergeService } from './merge-split.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class MergeDto {
  @IsUUID() secondaryId!: string;
}

class SplitDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID(undefined, { each: true })
  messageIds!: string[];
  @IsOptional() @IsString() @MaxLength(120) newName?: string;
}

@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/conversations')
export class ConversationMergeController {
  constructor(private readonly merge: ConversationMergeService) {}

  @Post(':primaryId/merge')
  @HttpCode(200)
  @Audit('conversation.merge', { resourceType: 'Conversation' })
  @ApiOperation({
    summary:
      'Fold a duplicate conversation into this one. Reassigns every message + note + ' +
      'attachment + assignment to the primary; archives the secondary with a redirect pointer.',
  })
  doMerge(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('primaryId') primaryId: string,
    @Body() dto: MergeDto,
  ) {
    const user = req.user as { id: string };
    return this.merge.merge({
      tenantId,
      projectId,
      primaryId,
      secondaryId: dto.secondaryId,
      actorId: user.id,
    });
  }

  @Post(':sourceId/split')
  @HttpCode(200)
  @Audit('conversation.split', { resourceType: 'Conversation' })
  @ApiOperation({
    summary:
      'Pull a list of messages off this conversation into a new one. Validates message IDs ' +
      'belong to the source so the operator cannot yank from another thread.',
  })
  doSplit(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('sourceId') sourceId: string,
    @Body() dto: SplitDto,
  ) {
    const user = req.user as { id: string };
    return this.merge.split({
      tenantId,
      projectId,
      sourceId,
      messageIds: dto.messageIds,
      newName: dto.newName,
      actorId: user.id,
    });
  }
}

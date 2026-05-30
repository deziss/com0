import {
  Body,
  Controller,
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
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsUUID,
} from 'class-validator';
import {
  PresenceService,
  type ActorKind,
  type PresenceStatus,
} from './presence.service.js';

class HeartbeatDto {
  @IsUUID() actorId!: string;
  @IsIn(['USER', 'CONTACT', 'AGENT']) actorKind!: ActorKind;
  @IsIn(['ONLINE', 'IDLE', 'OFFLINE', 'TYPING']) status!: PresenceStatus;
  @IsOptional() @IsUUID() scopeConversationId?: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

class OfflineDto {
  @IsUUID() actorId!: string;
  @IsOptional() @IsUUID() scopeConversationId?: string;
}

class BulkLookupDto {
  @IsArray() actorIds!: string[];
}

@ApiTags('presence')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/presence')
export class PresenceController {
  constructor(private readonly presence: PresenceService) {}

  @Post('heartbeat')
  @ApiOperation({
    summary:
      'Actor heartbeat. ONLINE/IDLE/OFFLINE for actor-level state, TYPING ' +
      'for per-conversation. Default TTL is 60s (8s for TYPING) — clients ' +
      'should refresh before TTL expires; missing beats flip back to OFFLINE.',
  })
  heartbeat(@Param('tenantId') tenantId: string, @Body() dto: HeartbeatDto) {
    return this.presence.heartbeat({ tenantId, ...dto });
  }

  @Post('offline')
  @HttpCode(204)
  offline(@Param('tenantId') tenantId: string, @Body() dto: OfflineDto) {
    return this.presence.setOffline({ tenantId, ...dto });
  }

  @Get('actors/:actorId')
  get(
    @Param('tenantId') tenantId: string,
    @Param('actorId') actorId: string,
    @Query('conversationId') conversationId?: string,
  ) {
    return this.presence.getState({
      tenantId,
      actorId,
      scopeConversationId: conversationId,
    });
  }

  @Post('bulk-lookup')
  bulk(@Param('tenantId') tenantId: string, @Body() dto: BulkLookupDto) {
    return this.presence.bulkStates({ tenantId, actorIds: dto.actorIds });
  }

  @Get('conversations/:conversationId/typing')
  typing(
    @Param('tenantId') tenantId: string,
    @Param('conversationId') conversationId: string,
  ) {
    return this.presence.typingInConversation({ tenantId, conversationId });
  }

  @Get('online-counts')
  counts(@Param('tenantId') tenantId: string) {
    return this.presence.onlineCountByKind(tenantId);
  }
}

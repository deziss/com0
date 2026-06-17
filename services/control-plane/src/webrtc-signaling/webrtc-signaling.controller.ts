import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  WebRtcSignalingService,
  type EventKind,
  type ParticipantKind,
  type ParticipantRole,
  type ParticipantState,
  type RoomKind,
} from './webrtc-signaling.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateRoomDto {
  @IsUUID() projectId!: string;
  @IsIn(['PSTN_BRIDGE', 'P2P', 'SFU', 'BROADCAST']) kind!: RoomKind;
  @IsOptional() @IsUUID() conversationId?: string;
  @IsOptional() @IsInt() @Min(2) maxParticipants?: number;
  @IsOptional() @IsString() joinSecret?: string;
}

class AssignSfuDto {
  @IsString() sfuNode!: string;
}

class CloseRoomDto {
  @IsString() reason!: string;
}

class JoinDto {
  @IsIn(['USER', 'CONTACT', 'AGENT', 'PSTN_LEG']) actorKind!: ParticipantKind;
  @IsOptional() @IsUUID() actorId?: string;
  @IsOptional() @IsString() displayName?: string;
  @IsOptional() @IsIn(['PUBLISHER', 'SUBSCRIBER', 'BOTH']) role?: ParticipantRole;
  @IsOptional() @IsString() joinSecret?: string;
}

class ParticipantStateDto {
  @IsIn(['JOINING', 'CONNECTED', 'RECONNECTING', 'LEFT', 'KICKED']) state!: ParticipantState;
  @IsOptional() @IsObject() mediaQuality?: Record<string, unknown>;
}

class EventDto {
  @IsString() kind!: EventKind;
  @IsOptional() @IsUUID() participantId?: string;
  @IsOptional() @IsObject() payload?: Record<string, unknown>;
}

class AttachRecordingDto {
  @IsUUID() recordingId!: string;
}

@ApiTags('webrtc-signaling')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/webrtc')
export class WebRtcSignalingController {
  constructor(
    private readonly rtc: WebRtcSignalingService,
    private readonly jwtSvc: JwtService,
    private readonly config: ConfigService,
  ) {}

  @Post('rooms')
  @Audit('webrtc.room.create', { resourceType: 'WebRtcRoom' })
  @ApiOperation({
    summary:
      'Create a room. Non-P2P rooms auto-issue a one-time joinSecret in the ' +
      'response — present it on /join. P2P rooms are open by default.',
  })
  createRoom(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateRoomDto,
  ) {
    const user = req.user as { id: string };
    return this.rtc.createRoom({ tenantId, ...dto, createdBy: user.id });
  }

  @Get('rooms')
  list(
    @Param('tenantId') tenantId: string,
    @Query('activeOnly') activeOnly?: string,
    @Query('limit') limit?: string,
  ) {
    return this.rtc.listRoomsForTenant({
      tenantId,
      activeOnly: activeOnly === 'true',
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('rooms/:id')
  get(@Param('id') id: string) {
    return this.rtc.getRoom(id);
  }

  @Post('rooms/:id/sfu-node')
  assignSfu(@Param('id') id: string, @Body() dto: AssignSfuDto) {
    return this.rtc.assignSfuNode({ roomId: id, sfuNode: dto.sfuNode });
  }

  @Post('rooms/:id/close')
  @Audit('webrtc.room.close', { resourceType: 'WebRtcRoom' })
  close(@Param('id') id: string, @Body() dto: CloseRoomDto) {
    return this.rtc.closeRoom({ roomId: id, reason: dto.reason });
  }

  @Post('rooms/:id/recording')
  @Audit('webrtc.room.recording', { resourceType: 'WebRtcRoom' })
  attachRecording(@Param('id') id: string, @Body() dto: AttachRecordingDto) {
    return this.rtc.attachRecording({ roomId: id, recordingId: dto.recordingId });
  }

  @Post('rooms/:id/join')
  join(@Param('id') id: string, @Body() dto: JoinDto) {
    return this.rtc.join({ roomId: id, ...dto });
  }

  /** Mint a short-lived JWT the client presents to the SFU's Socket.IO join event.
   *  Call after /join to get a token valid for the specific room + user. */
  @Post('rooms/:id/sfu-token')
  @ApiOperation({ summary: 'Issue a short-lived SFU JWT for direct socket connection.' })
  async sfuToken(
    @Param('tenantId') tenantId: string,
    @Param('id') roomId: string,
    @Req() req: Request,
  ) {
    const user = (req as unknown as { user: { id: string } }).user;
    // Signed with SFU_JWT_SECRET — different from the API JWT_SECRET so the
    // SFU can validate without knowing the main secret.
    const token = this.jwtSvc.sign(
      { tenantId, roomId, userId: user.id },
      { expiresIn: '1h' },
    );
    const sfuUrl = this.config.get<string>('SFU_URL') ?? 'http://localhost:8088';
    return {
      sfuUrl,
      sfuSocketPath: '/rtc',
      token,
      roomId,
    };
  }

  @Get('rooms/:id/participants')
  participants(@Param('id') id: string) {
    return this.rtc.listParticipants(id);
  }

  @Post('participants/:id/state')
  setParticipantState(@Param('id') id: string, @Body() dto: ParticipantStateDto) {
    return this.rtc.setParticipantState({ participantId: id, ...dto });
  }

  @Post('rooms/:id/events')
  @ApiOperation({
    summary:
      'Record a control-channel event (chat / hand-raise / mute / DTMF / ' +
      'recording toggle). The transport (WebSocket fan-out) is the realtime ' +
      'hub\'s job; this is the durable log behind the UI.',
  })
  recordEvent(@Param('id') id: string, @Body() dto: EventDto) {
    return this.rtc.recordEvent({ roomId: id, ...dto });
  }

  @Get('rooms/:id/events')
  events(@Param('id') id: string, @Query('limit') limit?: string) {
    return this.rtc.listEvents({ roomId: id, limit: limit ? Number(limit) : undefined });
  }
}

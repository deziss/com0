import {
  Controller, Get, Post, Patch, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsIn, IsInt, IsDateString } from 'class-validator';
import { VoiceSessionsService } from './voice-sessions.service.js';

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/voice/sessions')
export class VoiceSessionsController {
  constructor(private readonly svc: VoiceSessionsService) {}

  @Get()
  list(
    @Param('projectId') projectId: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listSessions(projectId, {
      status,
      from:   from   ? new Date(from)   : undefined,
      to:     to     ? new Date(to)     : undefined,
      limit:  limit  ? parseInt(limit,  10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Get(':callSid')
  get(@Param('callSid') callSid: string) {
    return this.svc.getByCallSid(callSid);
  }

  @Get(':callSid/legs')
  listLegs(@Param('callSid') callSid: string) {
    return this.svc.getByCallSid(callSid).then(s => this.svc.listLegs(s.id));
  }

  @Get(':callSid/trace')
  getTrace(@Param('callSid') callSid: string) {
    return this.svc.getByCallSid(callSid).then(s => this.svc.getTrace(s.id));
  }

  @Get('stats')
  stats(
    @Param('projectId') projectId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.svc.callStats(projectId, new Date(from), new Date(to));
  }
}

@Controller('internal/voice/sessions')
export class VoiceSessionsInternalController {
  constructor(private readonly svc: VoiceSessionsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() body: {
    projectId: string; tenantId: string; callSid: string;
    direction: 'INBOUND' | 'OUTBOUND'; provider: string;
    fromNumber: string; toNumber: string; senderId?: string; ivrFlowId?: string;
  }) {
    return this.svc.create(body.projectId, body.tenantId, body);
  }

  @Patch(':callSid/status')
  transition(
    @Param('callSid') callSid: string,
    @Body() body: {
      status: string; answeredAt?: string; endedAt?: string;
      durationSec?: number; hangupCause?: string;
      recordingSid?: string; recordingUrl?: string;
    },
  ) {
    return this.svc.transition(callSid, body.status, {
      answeredAt: body.answeredAt ? new Date(body.answeredAt) : undefined,
      endedAt:    body.endedAt    ? new Date(body.endedAt)    : undefined,
      durationSec: body.durationSec, hangupCause: body.hangupCause,
      recordingSid: body.recordingSid, recordingUrl: body.recordingUrl,
    });
  }

  @Post(':callSid/legs')
  @HttpCode(HttpStatus.CREATED)
  addLeg(
    @Param('callSid') callSid: string,
    @Body() body: { legSid: string; legType?: string; participant: string },
  ) {
    return this.svc.getByCallSid(callSid)
      .then(s => this.svc.addLeg(s.id, body));
  }

  @Patch('legs/:legSid/end')
  @HttpCode(HttpStatus.NO_CONTENT)
  endLeg(@Param('legSid') legSid: string) {
    return this.svc.endLeg(legSid);
  }

  @Post(':callSid/dtmf')
  @HttpCode(HttpStatus.NO_CONTENT)
  recordDtmf(
    @Param('callSid') callSid: string,
    @Body() body: { flowNode: string; digits: string },
  ) {
    return this.svc.getByCallSid(callSid)
      .then(s => this.svc.recordDtmf(s.id, body.flowNode, body.digits));
  }

  @Post(':callSid/trace')
  @HttpCode(HttpStatus.CREATED)
  appendTrace(
    @Param('callSid') callSid: string,
    @Body() body: {
      nodeId: string; nodeType: string;
      inputData?: Record<string, any>; outputData?: Record<string, any>;
    },
  ) {
    return this.svc.getByCallSid(callSid)
      .then(s => this.svc.appendTrace(s.id, body));
  }

  @Post(':callSid/quality')
  @HttpCode(HttpStatus.NO_CONTENT)
  recordQuality(
    @Param('callSid') callSid: string,
    @Body() body: {
      mosScore?: number; jitterMs?: number; packetLossPct?: number;
      rttMs?: number; codec?: string;
    },
  ) {
    return this.svc.getByCallSid(callSid)
      .then(s => this.svc.recordQuality(s.id, body));
  }
}

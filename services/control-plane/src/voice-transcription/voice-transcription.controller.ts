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
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  VoiceTranscriptionService,
  type TranscriptionProvider,
  type TranscriptSegment,
} from './voice-transcription.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class EnqueueDto {
  @IsUUID() recordingId!: string;
  @IsIn(['DEEPGRAM', 'ASSEMBLY_AI', 'WHISPER', 'OPENAI_REALTIME', 'AZURE_STT'])
  provider!: TranscriptionProvider;
  @IsOptional() @IsString() language?: string;
  @IsOptional() @IsBoolean() diarize?: boolean;
  @IsOptional() @IsArray() keywords?: string[];
}

class CompleteDto {
  @IsString() fullText!: string;
  @IsNumber() @Min(0) @Max(1) confidence!: number;
  @IsInt() @Min(0) durationMs!: number;
  @IsInt() @Min(0) costCents!: number;
  @IsArray() segments!: Omit<TranscriptSegment, 'id' | 'jobId'>[];
}

class FailDto {
  @IsString() error!: string;
}

class SentimentDto {
  @IsNumber() @Min(-1) @Max(1) sentiment!: number;
}

@ApiTags('voice-transcription')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/transcriptions')
export class VoiceTranscriptionController {
  constructor(private readonly stt: VoiceTranscriptionService) {}

  @Post()
  @Audit('voice_transcription.enqueue', { resourceType: 'VoiceTranscriptionJob' })
  enqueue(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: EnqueueDto,
  ) {
    const user = req.user as { id: string };
    return this.stt.enqueue({ tenantId, projectId, ...dto, triggeredBy: user.id });
  }

  @Get('search')
  @ApiOperation({
    summary:
      'Full-text search across the tenant\'s transcripts. Returns ts_headline ' +
      'snippets so the result panel can render highlights without a second ' +
      'round-trip. Postgres tsvector — switch to OpenSearch via the streams ' +
      'module at scale.',
  })
  search(
    @Param('tenantId') tenantId: string,
    @Query('q') query: string,
    @Query('limit') limit?: string,
  ) {
    return this.stt.search({ tenantId, query, limit: limit ? Number(limit) : undefined });
  }

  @Get('recordings/:recordingId')
  forRecording(
    @Param('tenantId') tenantId: string,
    @Param('recordingId') recordingId: string,
  ) {
    return this.stt.forRecording({ tenantId, recordingId });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.stt.findById(id);
  }

  @Get(':id/segments')
  segments(@Param('id') id: string) {
    return this.stt.segments(id);
  }

  @Post(':id/complete')
  complete(@Param('id') id: string, @Body() dto: CompleteDto) {
    return this.stt.complete({ jobId: id, ...dto });
  }

  @Post(':id/fail')
  fail(@Param('id') id: string, @Body() dto: FailDto) {
    return this.stt.fail({ jobId: id, error: dto.error });
  }

  @Post(':id/sentiment')
  sentiment(@Param('id') id: string, @Body() dto: SentimentDto) {
    return this.stt.attachSentiment({ jobId: id, sentiment: dto.sentiment });
  }
}

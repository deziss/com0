import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { VoiceRecordingService } from './recording.service.js';

@ApiTags('voice-recording')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/voice-recordings')
export class VoiceRecordingController {
  constructor(private readonly recordings: VoiceRecordingService) {}

  @Get('by-message/:messageId')
  @ApiOperation({
    summary:
      'List recordings for a single voice Message — typically one row per call. The signed ' +
      'audio URL points at the *redacted* audio file; the raw is never served to operators.',
  })
  byMessage(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('messageId') messageId: string,
  ) {
    return this.recordings.listForMessage(tenantId, projectId, messageId);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.recordings.get(tenantId, id);
  }
}

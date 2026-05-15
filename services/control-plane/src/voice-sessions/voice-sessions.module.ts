import { Module } from '@nestjs/common';
import { VoiceSessionsService } from './voice-sessions.service.js';
import { VoiceSessionsController, VoiceSessionsInternalController } from './voice-sessions.controller.js';

@Module({
  controllers: [VoiceSessionsController, VoiceSessionsInternalController],
  providers: [VoiceSessionsService],
  exports: [VoiceSessionsService],
})
export class VoiceSessionsModule {}

import { Module } from '@nestjs/common';
import { VoiceTranscriptionService } from './voice-transcription.service.js';
import { VoiceTranscriptionController } from './voice-transcription.controller.js';

@Module({
  controllers: [VoiceTranscriptionController],
  providers: [VoiceTranscriptionService],
  exports: [VoiceTranscriptionService],
})
export class VoiceTranscriptionModule {}

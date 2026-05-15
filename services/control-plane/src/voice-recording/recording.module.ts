import { Module } from '@nestjs/common';
import { VoiceRecordingService } from './recording.service.js';
import { VoiceRecordingController } from './recording.controller.js';

@Module({
  controllers: [VoiceRecordingController],
  providers: [VoiceRecordingService],
  exports: [VoiceRecordingService],
})
export class VoiceRecordingModule {}

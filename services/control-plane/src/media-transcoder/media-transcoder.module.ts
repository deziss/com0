import { Module } from '@nestjs/common';
import { MediaTranscoderService } from './media-transcoder.service.js';
import { MediaTranscoderController } from './media-transcoder.controller.js';

@Module({
  controllers: [MediaTranscoderController],
  providers: [MediaTranscoderService],
  exports: [MediaTranscoderService],
})
export class MediaTranscoderModule {}

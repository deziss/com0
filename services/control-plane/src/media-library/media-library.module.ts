import { Module } from '@nestjs/common';
import { MediaLibraryService } from './media-library.service.js';
import { MediaLibraryController } from './media-library.controller.js';

@Module({
  controllers: [MediaLibraryController],
  providers: [MediaLibraryService],
  exports: [MediaLibraryService],
})
export class MediaLibraryModule {}

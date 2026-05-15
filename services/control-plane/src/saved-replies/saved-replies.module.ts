import { Module } from '@nestjs/common';
import { SavedRepliesService } from './saved-replies.service.js';
import { SavedRepliesController } from './saved-replies.controller.js';

@Module({
  controllers: [SavedRepliesController],
  providers: [SavedRepliesService],
  exports: [SavedRepliesService],
})
export class SavedRepliesModule {}

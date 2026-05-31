import { Module } from '@nestjs/common';
import { SavedRepliesService } from './saved-replies.service.js';
import { SavedRepliesController } from './saved-replies.controller.js';
import { ResourceVersioningModule } from '../resource-versioning/snapshots.module.js';

@Module({
  imports: [ResourceVersioningModule],
  controllers: [SavedRepliesController],
  providers: [SavedRepliesService],
  exports: [SavedRepliesService],
})
export class SavedRepliesModule {}

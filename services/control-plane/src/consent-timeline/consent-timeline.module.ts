import { Module } from '@nestjs/common';
import { ConsentTimelineService } from './consent-timeline.service.js';
import { ConsentTimelineController } from './consent-timeline.controller.js';

@Module({
  controllers: [ConsentTimelineController],
  providers: [ConsentTimelineService],
  exports: [ConsentTimelineService],
})
export class ConsentTimelineModule {}

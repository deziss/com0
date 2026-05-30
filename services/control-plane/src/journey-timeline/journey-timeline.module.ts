import { Module } from '@nestjs/common';
import { JourneyTimelineService } from './journey-timeline.service.js';
import { JourneyTimelineController } from './journey-timeline.controller.js';

@Module({
  controllers: [JourneyTimelineController],
  providers: [JourneyTimelineService],
  exports: [JourneyTimelineService],
})
export class JourneyTimelineModule {}

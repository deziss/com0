import { Module } from '@nestjs/common';
import { EmailTrackingService } from './tracking.service.js';
import { EmailTrackingController } from './tracking.controller.js';
import { EngagementScoreModule } from '../engagement-score/engagement-score.module.js';
import { JourneyTimelineModule } from '../journey-timeline/journey-timeline.module.js';

@Module({
  imports: [EngagementScoreModule, JourneyTimelineModule],
  controllers: [EmailTrackingController],
  providers: [EmailTrackingService],
  exports: [EmailTrackingService],
})
export class EmailTrackingModule {}

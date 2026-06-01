import { Module } from '@nestjs/common';
import { BounceHandlerService } from './bounce-handler.service.js';
import {
  BounceHandlerController,
  SuppressionController,
  BounceHandlerInternalController,
} from './bounce-handler.controller.js';
import { EngagementScoreModule } from '../engagement-score/engagement-score.module.js';
import { JourneyTimelineModule } from '../journey-timeline/journey-timeline.module.js';

@Module({
  imports: [EngagementScoreModule, JourneyTimelineModule],
  controllers: [BounceHandlerController, SuppressionController, BounceHandlerInternalController],
  providers: [BounceHandlerService],
  exports: [BounceHandlerService],
})
export class BounceHandlerModule {}

import { Module } from '@nestjs/common';
import { EmailTrackingService } from './tracking.service.js';
import { EmailTrackingController } from './tracking.controller.js';
import { EngagementScoreModule } from '../engagement-score/engagement-score.module.js';

@Module({
  imports: [EngagementScoreModule],
  controllers: [EmailTrackingController],
  providers: [EmailTrackingService],
  exports: [EmailTrackingService],
})
export class EmailTrackingModule {}

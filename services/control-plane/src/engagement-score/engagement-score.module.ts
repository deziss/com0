import { Module } from '@nestjs/common';
import { EngagementScoreService } from './engagement-score.service.js';
import { EngagementScoreController } from './engagement-score.controller.js';

@Module({
  controllers: [EngagementScoreController],
  providers: [EngagementScoreService],
  exports: [EngagementScoreService],
})
export class EngagementScoreModule {}

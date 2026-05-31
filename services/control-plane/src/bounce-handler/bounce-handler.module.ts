import { Module } from '@nestjs/common';
import { BounceHandlerService } from './bounce-handler.service.js';
import {
  BounceHandlerController,
  SuppressionController,
  BounceHandlerInternalController,
} from './bounce-handler.controller.js';
import { EngagementScoreModule } from '../engagement-score/engagement-score.module.js';

@Module({
  imports: [EngagementScoreModule],
  controllers: [BounceHandlerController, SuppressionController, BounceHandlerInternalController],
  providers: [BounceHandlerService],
  exports: [BounceHandlerService],
})
export class BounceHandlerModule {}

import { Module } from '@nestjs/common';
import { ChurnRiskService } from './churn-risk.service.js';
import { ChurnRiskController, ChurnRiskAdminController } from './churn-risk.controller.js';
import { EngagementScoreModule } from '../engagement-score/engagement-score.module.js';

@Module({
  imports: [EngagementScoreModule],
  controllers: [ChurnRiskController, ChurnRiskAdminController],
  providers: [ChurnRiskService],
  exports: [ChurnRiskService],
})
export class ChurnRiskModule {}

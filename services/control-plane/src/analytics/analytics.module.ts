import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller.js';
import { DeliverabilityAdvisorController } from './deliverability-advisor.controller.js';
import { OpenSearchClient } from '../logs/opensearch/client.js';
import { RealtimeTilesService } from './realtime-tiles.service.js';
import { RealtimeTilesController } from './realtime-tiles.controller.js';

@Module({
  controllers: [AnalyticsController, DeliverabilityAdvisorController, RealtimeTilesController],
  providers: [OpenSearchClient, RealtimeTilesService],
  exports: [RealtimeTilesService],
})
export class AnalyticsModule {}

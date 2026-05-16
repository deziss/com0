import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller.js';
import { AnalyticsService } from './analytics.service.js';
import { DeliverabilityAdvisorController } from './deliverability-advisor.controller.js';
import { OpenSearchClient } from '../logs/opensearch/client.js';
import { RealtimeTilesService } from './realtime-tiles.service.js';
import { RealtimeTilesController } from './realtime-tiles.controller.js';

@Module({
  controllers: [AnalyticsController, DeliverabilityAdvisorController, RealtimeTilesController],
  providers: [AnalyticsService, OpenSearchClient, RealtimeTilesService],
  exports: [AnalyticsService, RealtimeTilesService],
})
export class AnalyticsModule {}

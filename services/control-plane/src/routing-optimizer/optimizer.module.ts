import { Module } from '@nestjs/common';
import { CostModule } from '../cost/cost.module.js';
import { ProviderHealthModule } from '../provider-health/provider-health.module.js';
import { RoutingOptimizerService } from './optimizer.service.js';
import { RoutingOptimizerController } from './optimizer.controller.js';

@Module({
  imports: [CostModule, ProviderHealthModule],
  controllers: [RoutingOptimizerController],
  providers: [RoutingOptimizerService],
  exports: [RoutingOptimizerService],
})
export class RoutingOptimizerModule {}

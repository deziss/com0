import { Module } from '@nestjs/common';
import { CostAnomalyService } from './anomaly.service.js';
import { CostAnomalyController } from './anomaly.controller.js';

@Module({
  controllers: [CostAnomalyController],
  providers: [CostAnomalyService],
  exports: [CostAnomalyService],
})
export class CostAnomalyModule {}

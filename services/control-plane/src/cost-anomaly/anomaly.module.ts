import { Module } from '@nestjs/common';
import { CostAnomalyService } from './anomaly.service.js';
import { CostAnomalyController } from './anomaly.controller.js';
import { CostAnomalyWorker } from './anomaly.worker.js';

@Module({
  controllers: [CostAnomalyController],
  providers: [CostAnomalyService, CostAnomalyWorker],
  exports: [CostAnomalyService],
})
export class CostAnomalyModule {}

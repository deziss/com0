import { Module } from '@nestjs/common';
import { DeflectionMetricsService } from './deflection-metrics.service.js';
import { DeflectionMetricsController } from './deflection-metrics.controller.js';

@Module({
  controllers: [DeflectionMetricsController],
  providers: [DeflectionMetricsService],
  exports: [DeflectionMetricsService],
})
export class DeflectionMetricsModule {}

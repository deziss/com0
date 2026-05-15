import { Module } from '@nestjs/common';
import { SuppressionController } from './suppression.controller.js';
import { SuppressionCsvController } from './suppression.csv.js';
import { SuppressionService } from './suppression.service.js';

@Module({
  controllers: [SuppressionController, SuppressionCsvController],
  providers: [SuppressionService],
  exports: [SuppressionService],
})
export class SuppressionModule {}

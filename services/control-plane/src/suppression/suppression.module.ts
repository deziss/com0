import { Module } from '@nestjs/common';
import { SuppressionController } from './suppression.controller.js';
import { SuppressionCsvController } from './suppression.csv.js';

@Module({
  controllers: [SuppressionController, SuppressionCsvController],
})
export class SuppressionModule {}

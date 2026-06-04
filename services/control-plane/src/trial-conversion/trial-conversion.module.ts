import { Module } from '@nestjs/common';
import { TrialConversionService } from './trial-conversion.service.js';
import {
  TrialConversionController,
  TrialConversionAdminController,
} from './trial-conversion.controller.js';
import { TrialConversionWorker } from './trial-conversion.worker.js';

@Module({
  controllers: [TrialConversionController, TrialConversionAdminController],
  providers: [TrialConversionService, TrialConversionWorker],
  exports: [TrialConversionService],
})
export class TrialConversionModule {}

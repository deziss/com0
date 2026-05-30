import { Module } from '@nestjs/common';
import { TrialConversionService } from './trial-conversion.service.js';
import {
  TrialConversionController,
  TrialConversionAdminController,
} from './trial-conversion.controller.js';

@Module({
  controllers: [TrialConversionController, TrialConversionAdminController],
  providers: [TrialConversionService],
  exports: [TrialConversionService],
})
export class TrialConversionModule {}

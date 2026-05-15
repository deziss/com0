import { Module } from '@nestjs/common';
import { NumberMaskingService } from './number-masking.service.js';
import {
  NumberMaskingPoolController,
  NumberMaskingSessionsController,
  NumberMaskingInternalController,
} from './number-masking.controller.js';

@Module({
  controllers: [
    NumberMaskingPoolController,
    NumberMaskingSessionsController,
    NumberMaskingInternalController,
  ],
  providers: [NumberMaskingService],
  exports: [NumberMaskingService],
})
export class NumberMaskingModule {}

import { Module } from '@nestjs/common';
import { WarmupRampService } from './warmup-ramp.service.js';
import { WarmupRampController } from './warmup-ramp.controller.js';

@Module({
  controllers: [WarmupRampController],
  providers: [WarmupRampService],
  exports: [WarmupRampService],
})
export class WarmupRampModule {}

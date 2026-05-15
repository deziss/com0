import { Module } from '@nestjs/common';
import { WarmupService } from './warmup.service.js';
import { WarmupController } from './warmup.controller.js';

@Module({
  controllers: [WarmupController],
  providers: [WarmupService],
  exports: [WarmupService],
})
export class WarmupModule {}

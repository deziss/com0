import { Module } from '@nestjs/common';
import { WarmupRampService } from './warmup-ramp.service.js';
import { WarmupRampController } from './warmup-ramp.controller.js';
import { EmailReputationModule } from '../email-reputation/email-reputation.module.js';

@Module({
  imports: [EmailReputationModule],
  controllers: [WarmupRampController],
  providers: [WarmupRampService],
  exports: [WarmupRampService],
})
export class WarmupRampModule {}

import { Module } from '@nestjs/common';
import { EmailReputationService } from './email-reputation.service.js';
import { EmailReputationController } from './email-reputation.controller.js';

@Module({
  controllers: [EmailReputationController],
  providers: [EmailReputationService],
  exports: [EmailReputationService],
})
export class EmailReputationModule {}

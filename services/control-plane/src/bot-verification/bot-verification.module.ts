import { Module } from '@nestjs/common';
import { BotVerificationService } from './bot-verification.service.js';
import {
  BotVerificationPublicController,
  BotVerificationAdminController,
} from './bot-verification.controller.js';

@Module({
  controllers: [BotVerificationPublicController, BotVerificationAdminController],
  providers: [BotVerificationService],
  exports: [BotVerificationService],
})
export class BotVerificationModule {}

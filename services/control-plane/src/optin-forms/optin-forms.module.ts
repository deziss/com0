import { Module } from '@nestjs/common';
import { OptinFormsService } from './optin-forms.service.js';
import {
  OptinFormsController,
  OptinFormsPublicController,
  OptinFormsInternalController,
} from './optin-forms.controller.js';
import { BotVerificationModule } from '../bot-verification/bot-verification.module.js';

@Module({
  imports: [BotVerificationModule],
  controllers: [OptinFormsController, OptinFormsPublicController, OptinFormsInternalController],
  providers: [OptinFormsService],
  exports: [OptinFormsService],
})
export class OptinFormsModule {}

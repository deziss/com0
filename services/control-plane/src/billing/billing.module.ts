import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { StripeWebhookController } from './stripe-webhook.controller.js';
import { UsageRecordService } from './usage.service.js';

@Module({
  controllers: [BillingController, StripeWebhookController],
  providers: [UsageRecordService],
  exports: [UsageRecordService],
})
export class BillingModule {}

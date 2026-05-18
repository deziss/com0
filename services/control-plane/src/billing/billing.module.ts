import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { StripeWebhookController } from './stripe-webhook.controller.js';
import { UsageRecordService } from './usage.service.js';
import { RazorpayService } from './razorpay.service.js';
import { DunningService } from './dunning.service.js';
import { InvoicePdfService } from './invoice-pdf.service.js';

@Module({
  controllers: [BillingController, StripeWebhookController],
  providers: [UsageRecordService, RazorpayService, DunningService, InvoicePdfService],
  exports: [UsageRecordService, RazorpayService, DunningService, InvoicePdfService],
})
export class BillingModule {}

import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { StripeWebhookController } from './stripe-webhook.controller.js';
import { UsageRecordService } from './usage.service.js';
import { RazorpayService } from './razorpay.service.js';
import { DunningService } from './dunning.service.js';
import { InvoicePdfService } from './invoice-pdf.service.js';
import { DunningWorker } from './dunning.worker.js';
import { PromoCodesModule } from '../promo-codes/promo-codes.module.js';
import { UsageAlertsModule } from '../usage-alerts/usage-alerts.module.js';

@Module({
  imports: [PromoCodesModule, UsageAlertsModule],
  controllers: [BillingController, StripeWebhookController],
  providers: [UsageRecordService, RazorpayService, DunningService, InvoicePdfService, DunningWorker],
  exports: [UsageRecordService, RazorpayService, DunningService, InvoicePdfService],
})
export class BillingModule {}

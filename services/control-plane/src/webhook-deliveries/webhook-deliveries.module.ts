import { Module } from '@nestjs/common';
import { WebhookDeliveriesService } from './webhook-deliveries.service.js';
import { WebhookDeliveriesController, WebhookDeliveriesInternalController } from './webhook-deliveries.controller.js';

@Module({
  controllers: [WebhookDeliveriesController, WebhookDeliveriesInternalController],
  providers: [WebhookDeliveriesService],
  exports: [WebhookDeliveriesService],
})
export class WebhookDeliveriesModule {}

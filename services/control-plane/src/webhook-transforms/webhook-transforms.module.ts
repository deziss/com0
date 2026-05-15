import { Module } from '@nestjs/common';
import { WebhookTransformsService } from './webhook-transforms.service.js';
import { WebhookTransformsController } from './webhook-transforms.controller.js';

@Module({
  controllers: [WebhookTransformsController],
  providers: [WebhookTransformsService],
  exports: [WebhookTransformsService],
})
export class WebhookTransformsModule {}

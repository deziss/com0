import { Module } from '@nestjs/common';
import { WebhookController } from './webhook.controller.js';
import { WebhookService } from './webhook.service.js';
import { WebhookRotationController } from './webhook-rotation.controller.js';
import { WebhookRotationService } from './webhook-rotation.service.js';
import { WebhookDlqController } from './dlq.controller.js';
import { WebhookTransformService } from './v2/transform.service.js';
import { WebhookTransformController } from './v2/transform.controller.js';
import { ResourceVersioningModule } from '../resource-versioning/snapshots.module.js';

@Module({
  imports: [ResourceVersioningModule],
  controllers: [
    WebhookController,
    WebhookRotationController,
    WebhookDlqController,
    WebhookTransformController,
  ],
  providers: [WebhookService, WebhookRotationService, WebhookTransformService],
  exports: [WebhookService, WebhookRotationService, WebhookTransformService],
})
export class WebhookModule {}

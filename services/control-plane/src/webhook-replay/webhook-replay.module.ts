import { Module } from '@nestjs/common';
import { WebhookReplayService } from './webhook-replay.service.js';
import { WebhookReplayController } from './webhook-replay.controller.js';

@Module({
  controllers: [WebhookReplayController],
  providers: [WebhookReplayService],
  exports: [WebhookReplayService],
})
export class WebhookReplayModule {}

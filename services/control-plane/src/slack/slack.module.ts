import { Module } from '@nestjs/common';
import { SlackBridgeService } from './slack-bridge.service.js';
import { SlackController } from './slack.controller.js';

@Module({
  controllers: [SlackController],
  providers: [SlackBridgeService],
  exports: [SlackBridgeService],
})
export class SlackModule {}

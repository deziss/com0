import { Module } from '@nestjs/common';
import { MessageRetryService } from './message-retry.service.js';
import { MessageRetryController, MessageRetryInternalController } from './message-retry.controller.js';

@Module({
  controllers: [MessageRetryController, MessageRetryInternalController],
  providers: [MessageRetryService],
  exports: [MessageRetryService],
})
export class MessageRetryModule {}

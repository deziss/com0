import { Module, forwardRef } from '@nestjs/common';
import { ScheduledMessagesService } from './scheduled-messages.service.js';
import { ScheduledMessagesController, ScheduledMessagesInternalController } from './scheduled-messages.controller.js';
import { ScheduledMessagesWorker } from './scheduled-messages.worker.js';
import { MessagingModule } from '../messaging/messaging.module.js';

@Module({
  imports: [forwardRef(() => MessagingModule)],
  controllers: [ScheduledMessagesController, ScheduledMessagesInternalController],
  providers: [ScheduledMessagesService, ScheduledMessagesWorker],
  exports: [ScheduledMessagesService],
})
export class ScheduledMessagesModule {}

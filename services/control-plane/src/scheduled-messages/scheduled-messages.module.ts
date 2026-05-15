import { Module } from '@nestjs/common';
import { ScheduledMessagesService } from './scheduled-messages.service.js';
import { ScheduledMessagesController, ScheduledMessagesInternalController } from './scheduled-messages.controller.js';

@Module({
  controllers: [ScheduledMessagesController, ScheduledMessagesInternalController],
  providers: [ScheduledMessagesService],
  exports: [ScheduledMessagesService],
})
export class ScheduledMessagesModule {}

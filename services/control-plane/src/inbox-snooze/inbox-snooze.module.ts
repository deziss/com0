import { Module } from '@nestjs/common';
import { InboxSnoozeService } from './inbox-snooze.service.js';
import { InboxSnoozeController } from './inbox-snooze.controller.js';

@Module({
  controllers: [InboxSnoozeController],
  providers: [InboxSnoozeService],
  exports: [InboxSnoozeService],
})
export class InboxSnoozeModule {}

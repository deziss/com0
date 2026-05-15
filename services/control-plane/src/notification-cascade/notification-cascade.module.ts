import { Module } from '@nestjs/common';
import { NotificationCascadeService } from './notification-cascade.service.js';
import {
  NotificationCascadeController,
  NotificationPreferencesController,
  NotificationCascadeInternalController,
} from './notification-cascade.controller.js';

@Module({
  controllers: [
    NotificationCascadeController,
    NotificationPreferencesController,
    NotificationCascadeInternalController,
  ],
  providers: [NotificationCascadeService],
  exports: [NotificationCascadeService],
})
export class NotificationCascadeModule {}

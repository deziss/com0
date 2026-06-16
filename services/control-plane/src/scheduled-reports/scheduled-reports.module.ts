import { Module } from '@nestjs/common';
import { ScheduledReportsService } from './scheduled-reports.service.js';
import { ScheduledReportsController } from './scheduled-reports.controller.js';
import { ScheduledReportsWorker } from './scheduled-reports.worker.js';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { DlqModule } from '../dlq/dlq.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';

@Module({
  imports: [AnalyticsModule, DlqModule, MessagingModule],
  controllers: [ScheduledReportsController],
  providers: [ScheduledReportsService, ScheduledReportsWorker],
  exports: [ScheduledReportsService],
})
export class ScheduledReportsModule {}

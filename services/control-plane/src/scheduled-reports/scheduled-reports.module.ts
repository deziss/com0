import { Module } from '@nestjs/common';
import { ScheduledReportsService } from './scheduled-reports.service.js';
import { ScheduledReportsController } from './scheduled-reports.controller.js';

@Module({
  controllers: [ScheduledReportsController],
  providers: [ScheduledReportsService],
  exports: [ScheduledReportsService],
})
export class ScheduledReportsModule {}

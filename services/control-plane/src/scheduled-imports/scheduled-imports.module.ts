import { Module } from '@nestjs/common';
import { ScheduledImportsService } from './scheduled-imports.service.js';
import { ScheduledImportsController } from './scheduled-imports.controller.js';
import { ScheduledImportsWorker } from './scheduled-imports.worker.js';

@Module({
  controllers: [ScheduledImportsController],
  providers: [ScheduledImportsService, ScheduledImportsWorker],
  exports: [ScheduledImportsService],
})
export class ScheduledImportsModule {}

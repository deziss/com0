import { Module } from '@nestjs/common';
import { ScheduledImportsService } from './scheduled-imports.service.js';
import { ScheduledImportsController } from './scheduled-imports.controller.js';

@Module({
  controllers: [ScheduledImportsController],
  providers: [ScheduledImportsService],
  exports: [ScheduledImportsService],
})
export class ScheduledImportsModule {}

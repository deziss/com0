import { Module } from '@nestjs/common';
import { EmailTrackingService } from './tracking.service.js';
import { EmailTrackingController } from './tracking.controller.js';

@Module({
  controllers: [EmailTrackingController],
  providers: [EmailTrackingService],
  exports: [EmailTrackingService],
})
export class EmailTrackingModule {}

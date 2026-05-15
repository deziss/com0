import { Module } from '@nestjs/common';
import { UsageAlertsService } from './usage-alerts.service.js';
import { UsageAlertsController } from './usage-alerts.controller.js';

@Module({
  controllers: [UsageAlertsController],
  providers: [UsageAlertsService],
  exports: [UsageAlertsService],
})
export class UsageAlertsModule {}

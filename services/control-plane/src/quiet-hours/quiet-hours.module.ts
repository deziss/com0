import { Module } from '@nestjs/common';
import { QuietHoursService } from './quiet-hours.service.js';
import { QuietHoursController } from './quiet-hours.controller.js';

@Module({
  controllers: [QuietHoursController],
  providers: [QuietHoursService],
  exports: [QuietHoursService],
})
export class QuietHoursModule {}

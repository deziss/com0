import { Module } from '@nestjs/common';
import { HolidayCalendarService } from './holiday-calendar.service.js';
import { HolidayCalendarController } from './holiday-calendar.controller.js';

@Module({
  controllers: [HolidayCalendarController],
  providers: [HolidayCalendarService],
  exports: [HolidayCalendarService],
})
export class HolidayCalendarModule {}

import { Module } from '@nestjs/common';
import { SendTimeService } from './send-time.service.js';
import { SendTimeController } from './send-time.controller.js';

@Module({
  controllers: [SendTimeController],
  providers: [SendTimeService],
  exports: [SendTimeService],
})
export class SendTimeModule {}

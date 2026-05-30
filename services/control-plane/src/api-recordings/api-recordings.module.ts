import { Module } from '@nestjs/common';
import { ApiRecordingsService } from './api-recordings.service.js';
import { ApiRecordingsController } from './api-recordings.controller.js';

@Module({
  controllers: [ApiRecordingsController],
  providers: [ApiRecordingsService],
  exports: [ApiRecordingsService],
})
export class ApiRecordingsModule {}

import { Module } from '@nestjs/common';
import { SegmentsService } from './segments.service.js';
import { SegmentsController } from './segments.controller.js';

@Module({
  controllers: [SegmentsController],
  providers: [SegmentsService],
  exports: [SegmentsService],
})
export class SegmentsModule {}

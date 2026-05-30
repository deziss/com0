import { Module } from '@nestjs/common';
import { SmartSegmentsService } from './smart-segments.service.js';
import { SmartSegmentsController } from './smart-segments.controller.js';

@Module({
  controllers: [SmartSegmentsController],
  providers: [SmartSegmentsService],
  exports: [SmartSegmentsService],
})
export class SmartSegmentsModule {}

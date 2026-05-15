import { Module } from '@nestjs/common';
import { DlqService } from './dlq.service.js';
import { DlqController } from './dlq.controller.js';

@Module({
  controllers: [DlqController],
  providers: [DlqService],
  exports: [DlqService],
})
export class DlqModule {}

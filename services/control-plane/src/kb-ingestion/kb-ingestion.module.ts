import { Module } from '@nestjs/common';
import { KbIngestionService } from './kb-ingestion.service.js';
import { KbIngestionController } from './kb-ingestion.controller.js';

@Module({
  controllers: [KbIngestionController],
  providers: [KbIngestionService],
  exports: [KbIngestionService],
})
export class KbIngestionModule {}

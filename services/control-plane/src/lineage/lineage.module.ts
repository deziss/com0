import { Module } from '@nestjs/common';
import { LineageService } from './lineage.service.js';
import { LineageController } from './lineage.controller.js';

@Module({
  controllers: [LineageController],
  providers: [LineageService],
  exports: [LineageService],
})
export class LineageModule {}

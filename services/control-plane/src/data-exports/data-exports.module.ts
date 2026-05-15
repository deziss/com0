import { Module } from '@nestjs/common';
import { DataExportsService } from './data-exports.service.js';
import { DataExportsController, DataExportsInternalController } from './data-exports.controller.js';

@Module({
  controllers: [DataExportsController, DataExportsInternalController],
  providers: [DataExportsService],
  exports: [DataExportsService],
})
export class DataExportsModule {}

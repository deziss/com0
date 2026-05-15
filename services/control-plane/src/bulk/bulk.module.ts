import { Module } from '@nestjs/common';
import { BulkService } from './bulk.service.js';
import { BulkController } from './bulk.controller.js';

@Module({
  controllers: [BulkController],
  providers: [BulkService],
  exports: [BulkService],
})
export class BulkModule {}

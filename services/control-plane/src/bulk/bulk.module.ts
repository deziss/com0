import { Module, forwardRef } from '@nestjs/common';
import { BulkService } from './bulk.service.js';
import { BulkController } from './bulk.controller.js';
import { BulkDripWorker } from './bulk-drip.worker.js';
import { MessagingModule } from '../messaging/messaging.module.js';

@Module({
  imports: [forwardRef(() => MessagingModule)],
  controllers: [BulkController],
  providers: [BulkService, BulkDripWorker],
  exports: [BulkService],
})
export class BulkModule {}

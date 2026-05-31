import { Module } from '@nestjs/common';
import { DlrReconciliationService } from './dlr-reconciliation.service.js';
import { DlrReconciliationController } from './dlr-reconciliation.controller.js';
import { DlrReconciliationWorker } from './dlr-reconciliation.worker.js';

@Module({
  controllers: [DlrReconciliationController],
  providers: [DlrReconciliationService, DlrReconciliationWorker],
  exports: [DlrReconciliationService],
})
export class DlrReconciliationModule {}

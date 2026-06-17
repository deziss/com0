import { Module } from '@nestjs/common';
import { DlrReconciliationService } from './dlr-reconciliation.service.js';
import { DlrReconciliationController } from './dlr-reconciliation.controller.js';
import { DlrReconciliationWorker } from './dlr-reconciliation.worker.js';
import { WorkflowsModule } from '../workflows/workflows.module.js';

@Module({
  imports: [WorkflowsModule],
  controllers: [DlrReconciliationController],
  providers: [DlrReconciliationService, DlrReconciliationWorker],
  exports: [DlrReconciliationService],
})
export class DlrReconciliationModule {}

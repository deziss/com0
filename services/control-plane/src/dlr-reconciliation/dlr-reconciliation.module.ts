import { Module } from '@nestjs/common';
import { DlrReconciliationService } from './dlr-reconciliation.service.js';
import { DlrReconciliationController } from './dlr-reconciliation.controller.js';

@Module({
  controllers: [DlrReconciliationController],
  providers: [DlrReconciliationService],
  exports: [DlrReconciliationService],
})
export class DlrReconciliationModule {}

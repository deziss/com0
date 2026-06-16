import { Module } from '@nestjs/common';
import { CompliancePostureWorker } from './compliance-posture.worker.js';
import { ComplianceModule } from '../compliance/compliance.module.js';

@Module({
  imports: [ComplianceModule],
  providers: [CompliancePostureWorker],
})
export class CompliancePostureModule {}

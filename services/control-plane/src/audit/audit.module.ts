import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AuditService } from './audit.service.js';
import { AuditInterceptor } from './audit.interceptor.js';
import { AuditController } from './audit.controller.js';
import { provideRequestContext } from './context.js';
import { AuditChainVerificationService } from './chain-verification.service.js';
import { AuditChainVerificationController } from './chain-verification.controller.js';
import { AuditExportService } from './export.service.js';
import { AuditExportController } from './export.controller.js';
import { AuditDiffService } from './diff.service.js';
import { AuditDiffController } from './diff.controller.js';

@Global()
@Module({
  controllers: [
    AuditController,
    AuditChainVerificationController,
    AuditExportController,
    AuditDiffController,
  ],
  providers: [
    AuditService,
    AuditChainVerificationService,
    AuditExportService,
    AuditDiffService,
    provideRequestContext(),
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
  exports: [
    AuditService,
    AuditChainVerificationService,
    AuditExportService,
    AuditDiffService,
  ],
})
export class AuditModule {}

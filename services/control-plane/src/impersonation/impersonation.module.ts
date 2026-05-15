import { Module } from '@nestjs/common';
import { ImpersonationService } from './impersonation.service.js';
import {
  AdminImpersonationController,
  TenantImpersonationController,
} from './impersonation.controller.js';

@Module({
  controllers: [AdminImpersonationController, TenantImpersonationController],
  providers: [ImpersonationService],
  exports: [ImpersonationService],
})
export class ImpersonationModule {}

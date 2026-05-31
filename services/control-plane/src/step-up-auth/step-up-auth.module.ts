import { Global, Module } from '@nestjs/common';
import { StepUpAuthService } from './step-up-auth.service.js';
import { StepUpAuthController } from './step-up-auth.controller.js';
import { StepUpGuard } from './step-up.guard.js';

// Global so other modules can decorate routes with @StepUp(...) without
// each one having to import StepUpAuthModule.
@Global()
@Module({
  controllers: [StepUpAuthController],
  providers: [StepUpAuthService, StepUpGuard],
  exports: [StepUpAuthService, StepUpGuard],
})
export class StepUpAuthModule {}
